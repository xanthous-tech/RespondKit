import {
  CreateClientSessionResponseV1Schema,
  CreateThreadResponseV1Schema,
  ListMessagesResponseV1Schema,
  ListThreadStatusesResponseV1Schema,
  SendMessageResponseV1Schema,
  type ClientMessageId,
  type SessionToken,
  type ThreadId,
} from "@respondkit/protocol";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { agentTokenHash } from "./agent-api";
import { createHttpApp } from "./http";
import {
  TEST_ORIGIN,
  TEST_TOPOLOGY,
  createCustomerFixture,
  createTestEnv,
  seedTopology,
} from "../test/fixtures";

function authorizationHeaders(sessionToken: string): Record<string, string> {
  return {
    authorization: `Bearer ${sessionToken}`,
    "content-type": "application/json",
    origin: TEST_ORIGIN,
  };
}

async function sendCustomerMessage(input: {
  readonly sessionToken: string;
  readonly threadId: ThreadId;
  readonly clientMessageId: ClientMessageId;
  readonly text: string;
}) {
  return createHttpApp().request(
    `/v1/threads/${input.threadId}/messages`,
    {
      method: "POST",
      headers: authorizationHeaders(input.sessionToken),
      body: JSON.stringify({ clientMessageId: input.clientMessageId, text: input.text }),
    },
    createTestEnv(),
  );
}

async function pollMessages(input: {
  readonly sessionToken: string;
  readonly threadId: ThreadId;
  readonly after?: string;
}) {
  const response = await createHttpApp().request(
    `/v1/threads/${input.threadId}/messages${
      input.after === undefined ? "" : `?after=${encodeURIComponent(input.after)}`
    }`,
    { headers: authorizationHeaders(input.sessionToken) },
    createTestEnv(),
  );
  expect(response.status).toBe(200);
  return ListMessagesResponseV1Schema.parse(await response.json());
}

async function createSession(input: {
  readonly installationId: string;
  readonly userId: string;
}): Promise<SessionToken> {
  const response = await createHttpApp().request(
    "/v1/client/sessions",
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: TEST_ORIGIN },
      body: JSON.stringify({
        inboxId: TEST_TOPOLOGY.inboxId,
        installationId: input.installationId,
        context: { userId: input.userId, locale: "my-MM" },
      }),
    },
    createTestEnv(),
  );
  expect(response.status).toBe(201);
  return CreateClientSessionResponseV1Schema.parse(await response.json()).session.token;
}

beforeEach(async () => {
  await seedTopology();
});

describe("customer HTTP API", () => {
  it("writes customer messages immediately available in D1 with idempotent replay and conflict protection", async () => {
    const customer = await createCustomerFixture();
    const clientMessageId = `client_message_${crypto.randomUUID()}` as ClientMessageId;
    const text = "စာတမ်းကို export မလုပ်နိုင်ပါ။ ";

    const response = await sendCustomerMessage({
      ...customer,
      clientMessageId,
      text,
    });
    expect(response.status).toBe(201);
    const { acceptance } = SendMessageResponseV1Schema.parse(await response.json());
    expect(acceptance.clientMessageId).toBe(clientMessageId);
    expect(acceptance.status).toBe("available");
    expect(acceptance.message).toEqual(
      expect.objectContaining({
        id: acceptance.messageId,
        clientMessageId,
        direction: "customer_to_operator",
        text,
        language: "my-MM",
        state: "available",
      }),
    );

    const row = await env.DB.prepare(
      `SELECT processing_status, customer_availability, operator_projection_status,
              discord_audit_status, customer_visible_text, operator_visible_text, workflow_instance_id
       FROM message WHERE id = ?`,
    )
      .bind(acceptance.messageId)
      .first();
    expect(row).toEqual({
      processing_status: "succeeded",
      customer_availability: "available",
      operator_projection_status: "not_applicable",
      discord_audit_status: "not_applicable",
      customer_visible_text: text,
      operator_visible_text: text,
      workflow_instance_id: acceptance.messageId,
    });

    const threadRow = await env.DB.prepare(
      "SELECT last_customer_at, last_activity_at, updated_at FROM thread WHERE id = ?",
    )
      .bind(customer.threadId)
      .first<{ last_customer_at: number | null; last_activity_at: number; updated_at: number }>();
    expect(threadRow?.last_customer_at).not.toBeNull();
    expect(threadRow?.last_activity_at).toBeGreaterThanOrEqual(threadRow!.last_customer_at!);

    const transcript = await pollMessages(customer);
    expect(transcript.messages).toEqual([
      expect.objectContaining({
        id: acceptance.messageId,
        clientMessageId,
        direction: "customer_to_operator",
        text,
        state: "available",
      }),
    ]);

    const duplicate = await sendCustomerMessage({
      ...customer,
      clientMessageId,
      text,
    });
    expect(duplicate.status).toBe(200);
    expect(SendMessageResponseV1Schema.parse(await duplicate.json()).acceptance).toEqual(
      acceptance,
    );

    const conflicting = await sendCustomerMessage({
      ...customer,
      clientMessageId,
      text: "This edit must not replace the first payload.",
    });
    expect(conflicting.status).toBe(409);
    await expect(conflicting.json()).resolves.toMatchObject({
      error: { code: "conflict", retryable: false },
    });
  });

  it("rejects sends to closed threads", async () => {
    const customer = await createCustomerFixture();
    await env.DB.prepare("UPDATE thread SET status = 'closed', closed_at = ? WHERE id = ?")
      .bind(Date.now(), customer.threadId)
      .run();

    const response = await sendCustomerMessage({
      ...customer,
      clientMessageId: `client_closed_${crypto.randomUUID()}` as ClientMessageId,
      text: "Are you still there?",
    });
    expect(response.status).toBe(409);
  });

  it("updates latest_reply_cursor on agent reply and acknowledges customer read cursor", async () => {
    const customer = await createCustomerFixture();
    const agentToken = "test-only-agent-token-for-http-test";
    const apiEnv = createTestEnv({
      [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: await agentTokenHash(agentToken),
      [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
    });
    const app = createHttpApp();

    const initialStatus = ListThreadStatusesResponseV1Schema.parse(
      await (
        await app.request(
          "/v1/thread-statuses",
          { headers: authorizationHeaders(customer.sessionToken) },
          apiEnv,
        )
      ).json(),
    );
    expect(initialStatus.threads[0]?.latestReplyCursor).toBe("0");

    const replyResponse = await app.request(
      `/v1/agent/threads/${customer.threadId}/replies`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text: "We fixed your export.",
          idempotencyKey: "http-reply-1",
        }),
      },
      apiEnv,
    );
    expect(replyResponse.status).toBe(202);

    const page = await pollMessages(customer);
    expect(page.messages).toEqual([
      expect.objectContaining({
        direction: "operator_to_customer",
        text: "We fixed your export.",
        state: "available",
      }),
    ]);

    const updatedStatus = ListThreadStatusesResponseV1Schema.parse(
      await (
        await app.request(
          "/v1/thread-statuses",
          { headers: authorizationHeaders(customer.sessionToken) },
          apiEnv,
        )
      ).json(),
    );
    expect(updatedStatus.threads[0]?.latestReplyCursor).toBe(page.nextCursor);

    const readOk = await app.request(
      `/v1/threads/${customer.threadId}/read`,
      {
        method: "POST",
        headers: authorizationHeaders(customer.sessionToken),
        body: JSON.stringify({ cursor: page.nextCursor }),
      },
      apiEnv,
    );
    expect(readOk.status).toBe(200);
    expect(
      await env.DB.prepare("SELECT customer_read_cursor FROM thread WHERE id = ?")
        .bind(customer.threadId)
        .first("customer_read_cursor"),
    ).toBe(Number(page.nextCursor));

    const readInvalid = await app.request(
      `/v1/threads/${customer.threadId}/read`,
      {
        method: "POST",
        headers: authorizationHeaders(customer.sessionToken),
        body: JSON.stringify({ cursor: "999999" }),
      },
      apiEnv,
    );
    expect(readInvalid.status).toBe(400);
  });

  it("enforces origin allowlists, loopback wildcards, and CORS headers on auth errors", async () => {
    const app = createHttpApp();
    const apiEnv = createTestEnv();

    const rejected = await app.request(
      "/v1/client/sessions",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://attacker.example" },
        body: JSON.stringify({
          inboxId: TEST_TOPOLOGY.inboxId,
          installationId: "installation_untrusted",
        }),
      },
      apiEnv,
    );
    expect(rejected.status).toBe(403);
    expect(rejected.headers.get("access-control-allow-origin")).toBeNull();

    const customer = await createCustomerFixture();
    expect(
      (
        await app.request(
          "/v1/threads",
          { headers: { authorization: `Bearer ${customer.sessionToken}` } },
          apiEnv,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(
          "/v1/threads",
          { headers: { authorization: `Bearer ${customer.sessionToken}`, origin: "not-a-url" } },
          apiEnv,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(
          "/v1/threads",
          {
            headers: {
              authorization: `Bearer ${customer.sessionToken}`,
              origin: "https://attacker.example",
            },
          },
          apiEnv,
        )
      ).status,
    ).toBe(403);

    await env.DB.batch([
      env.DB.prepare("DELETE FROM visitor_alias"),
      env.DB.prepare("DELETE FROM thread"),
      env.DB.prepare("DELETE FROM visitor"),
    ]);
    const missingVisitor = await app.request(
      "/v1/threads",
      { headers: authorizationHeaders(customer.sessionToken) },
      apiEnv,
    );
    expect(missingVisitor.status).toBe(401);
    expect(missingVisitor.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);

    await env.DB.prepare("UPDATE allowed_origin SET origin = ? WHERE id = ?")
      .bind("http://localhost:*", "allowed_origin_test")
      .run();
    const wildcard = await app.request(
      "/v1/client/sessions",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:5174" },
        body: JSON.stringify({
          inboxId: TEST_TOPOLOGY.inboxId,
          installationId: "installation_localhost_wildcard",
        }),
      },
      apiEnv,
    );
    expect(wildcard.status).toBe(201);
    expect(wildcard.headers.get("access-control-allow-origin")).toBe("http://localhost:5174");
  });

  it("reports malformed JSON, health, preflight, and removes /v1/discord/interactions", async () => {
    const app = createHttpApp();
    const apiEnv = createTestEnv();

    const health = await app.request("/health", {}, apiEnv);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, service: "respondkit-api" });

    const preflight = await app.request(
      "/v1/threads",
      { method: "OPTIONS", headers: { origin: TEST_ORIGIN } },
      apiEnv,
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);

    const malformed = await app.request(
      "/v1/client/sessions",
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: TEST_ORIGIN },
        body: "{",
      },
      apiEnv,
    );
    expect(malformed.status).toBe(400);
    await expect(malformed.json()).resolves.toMatchObject({
      error: { code: "invalid_request", retryable: false },
    });

    const discord = await app.request(
      "/v1/discord/interactions",
      { method: "POST", body: "{}" },
      apiEnv,
    );
    expect(discord.status).toBe(404);
  });

  it("does not let another installation claim a transcript with an advisory user ID", async () => {
    const unique = crypto.randomUUID().replaceAll("-", "");
    const sharedUserId = `shared_user_${unique}`;
    const firstToken = await createSession({
      installationId: `installation_first_${unique}`,
      userId: sharedUserId,
    });
    const threadResponse = await createHttpApp().request(
      "/v1/threads",
      {
        method: "POST",
        headers: authorizationHeaders(firstToken),
        body: JSON.stringify({ clientThreadId: `private_thread_${unique}` }),
      },
      createTestEnv(),
    );
    expect(threadResponse.status).toBe(201);
    const privateThread = CreateThreadResponseV1Schema.parse(await threadResponse.json()).thread;

    const secondToken = await createSession({
      installationId: `installation_second_${unique}`,
      userId: sharedUserId,
    });
    const unauthorized = await createHttpApp().request(
      `/v1/threads/${privateThread.id}/messages`,
      { headers: authorizationHeaders(secondToken) },
      createTestEnv(),
    );
    expect(unauthorized.status).toBe(404);

    const visitors = await env.DB.prepare(
      "SELECT count(*) AS count FROM visitor WHERE workspace_id = ? AND inbox_id = ?",
    )
      .bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId)
      .first<{ count: number }>();
    expect(visitors?.count).toBe(2);
  });
});
