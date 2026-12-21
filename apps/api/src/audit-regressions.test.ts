import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";

import {
  createCustomerFixture,
  createTestEnv,
  seedTopology,
  TEST_ORIGIN,
  TEST_TOPOLOGY,
} from "../test/fixtures";
import { sha256Hex } from "./domain/crypto";
import { createHttpApp } from "./http";

const { workspaceId, inboxId } = TEST_TOPOLOGY;
const agentToken = "audit-agent-token";

beforeEach(() => seedTopology());

async function agentEnv(DB: D1Database = env.DB) {
  return {
    ...createTestEnv({ DB }),
    [`AGENT_TOKEN_${inboxId}`]: await sha256Hex(agentToken),
  };
}

function replyRequest(text: string, idempotencyKey: string): RequestInit {
  return {
    method: "POST",
    headers: { authorization: `Bearer ${agentToken}`, "content-type": "application/json" },
    body: JSON.stringify({ text, idempotencyKey }),
  };
}

it("shows an unread reply that the previous Worker publishes after the migration", async () => {
  const { sessionToken, threadId } = await createCustomerFixture();
  const publish = (id: string, authorKind: string, at: number) => [
    env.DB.prepare(
      `INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,
        original_text,customer_visible_text,processing_status,customer_availability,accepted_at)
       VALUES (?1,?2,?3,?4,?1,'operator_to_customer',?5,'Hi','Hi','succeeded','available',?6)`,
    ).bind(id, workspaceId, inboxId, threadId, authorKind, at),
    env.DB.prepare(
      `INSERT INTO customer_transcript_entry(workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at)
       VALUES (?,?,?,?,1,'available',?)`,
    ).bind(workspaceId, inboxId, threadId, id, at),
  ];
  const later = Date.now() + 60_000;
  await env.DB.batch([
    ...publish("old_worker_agent", "agent", later),
    ...publish("old_worker_operator", "operator", later - 1),
  ]);

  const statuses = await createHttpApp().request(
    "/v1/thread-statuses",
    { headers: { origin: TEST_ORIGIN, authorization: `Bearer ${sessionToken}` } },
    createTestEnv(),
  );
  expect(await statuses.json()).toMatchObject({ threads: [{ latestReplyCursor: "2" }] });
  expect(
    await env.DB.prepare(
      "SELECT last_agent_at,last_operator_at,last_customer_at,last_activity_at FROM thread WHERE id=?",
    )
      .bind(threadId)
      .first(),
  ).toEqual({
    last_agent_at: later,
    last_operator_at: later - 1,
    last_customer_at: null,
    last_activity_at: later,
  });
});

it("saves a reply and its follow-up email together or not at all", async () => {
  const { threadId } = await createCustomerFixture();
  await env.DB.prepare("UPDATE inbox SET email_config=? WHERE id=?")
    .bind(
      JSON.stringify({ from: "s@example.test", name: "Example", replyDomain: "r.example.test" }),
      inboxId,
    )
    .run();
  const count = (table: string) =>
    env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n");

  await env.DB.prepare("ALTER TABLE email_delivery RENAME TO email_delivery_down").run();
  const send = async () =>
    createHttpApp().request(
      `/v1/agent/threads/${threadId}/replies`,
      replyRequest("Fixed now", "together"),
      await agentEnv(),
    );
  expect((await send()).status).toBe(503);
  expect(await count("message")).toBe(0);
  expect(await count("agent_reply")).toBe(0);

  await env.DB.prepare("ALTER TABLE email_delivery_down RENAME TO email_delivery").run();
  expect(await (await send()).json()).toMatchObject({ status: "available", acceptance: "created" });
  expect(await (await send()).json()).toMatchObject({
    status: "available",
    acceptance: "existing",
  });
  expect(await count("message")).toBe(1);
  expect(await count("email_delivery")).toBe(1);
  expect(await env.DB.prepare("SELECT sender,subject,status FROM email_delivery").first()).toEqual({
    sender: "s@example.test",
    subject: `Example · Support ${threadId.slice(-8)}`,
    status: "pending",
  });
});

it("gives a racing reply with the same key and different text a conflict", async () => {
  const { threadId } = await createCustomerFixture();
  const apiEnv = await agentEnv();
  const responses = await Promise.all(
    ["First wording", "Second wording"].map(async (text) =>
      createHttpApp().request(
        `/v1/agent/threads/${threadId}/replies`,
        replyRequest(text, "raced"),
        apiEnv,
      ),
    ),
  );
  expect(new Set(responses.map((response) => response.status))).toEqual(new Set([202, 409]));
  expect(await env.DB.prepare("SELECT count(*) AS n FROM message").first("n")).toBe(1);
});

it("checks the session before it reads the body, and keeps CORS headers on a bad body", async () => {
  const { sessionToken, threadId } = await createCustomerFixture();
  const post = (headers: Record<string, string>) =>
    createHttpApp().request(
      `/v1/threads/${threadId}/messages`,
      { method: "POST", headers: { origin: TEST_ORIGIN, ...headers }, body: "{" },
      createTestEnv(),
    );
  expect((await post({})).status).toBe(401);
  const badBody = await post({ authorization: `Bearer ${sessionToken}` });
  expect(badBody.status).toBe(400);
  expect(badBody.headers.get("access-control-allow-origin")).toBe(TEST_ORIGIN);
});

it("answers browser preflight for customer routes only", async () => {
  const preflight = async (path: string) =>
    (
      await createHttpApp().request(
        path,
        { method: "OPTIONS", headers: { origin: TEST_ORIGIN } },
        createTestEnv(),
      )
    ).status;
  for (const path of [
    "/v1/client/sessions",
    "/v1/threads",
    "/v1/threads/thread_1/messages",
    "/v1/thread-statuses",
    "/v1/attachments",
    "/v1/attachments/att_1/parts/1",
  ]) {
    expect(await preflight(path), path).toBe(204);
  }
  expect(await preflight("/v1/agent/threads")).toBe(404);
});

it("retries an upload claim after the message insert failed", async () => {
  const { sessionToken, threadId } = await createCustomerFixture();
  const attachmentId = `att_${"c".repeat(64)}`;
  await env.DB.prepare(
    `INSERT INTO attachment(id,workspace_id,inbox_id,visitor_id,object_key,download_token,download_url,
      name,content_type,size,upload_id,part_size,status)
     SELECT ?,workspace_id,inbox_id,visitor_id,'key','token','https://api.example.test/f','a.txt','text/plain',1,'',1,'ready'
     FROM thread WHERE id=?`,
  )
    .bind(attachmentId, threadId)
    .run();
  const send = () =>
    createHttpApp().request(
      `/v1/threads/${threadId}/messages`,
      {
        method: "POST",
        headers: { origin: TEST_ORIGIN, authorization: `Bearer ${sessionToken}` },
        body: JSON.stringify({
          clientMessageId: "with-file",
          text: "See file",
          attachmentIds: [attachmentId],
        }),
      },
      createTestEnv(),
    );
  await env.DB.prepare(
    "CREATE TRIGGER message_down BEFORE INSERT ON message BEGIN SELECT RAISE(ABORT,'down'); END",
  ).run();
  expect((await send()).status).toBe(503);
  await env.DB.prepare("DROP TRIGGER message_down").run();
  expect((await send()).status).toBe(201);
});

it("counts a customer message the previous Worker saved but never finished", async () => {
  const { threadId } = await createCustomerFixture();
  const at = Date.now() + 60_000;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO message(id,workspace_id,inbox_id,thread_id,client_message_id,workflow_instance_id,direction,
        original_text,customer_visible_text,processing_status,customer_availability,accepted_at)
       VALUES ('old_customer',?,?,?,'old_client','old_workflow','customer_to_operator','Hi','Hi','processing','available',?)`,
    ).bind(workspaceId, inboxId, threadId, at),
    env.DB.prepare(
      `INSERT INTO customer_transcript_entry(workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at)
       VALUES (?,?,?,'old_customer',1,'processing',?)`,
    ).bind(workspaceId, inboxId, threadId, at),
  ]);
  expect(
    await env.DB.prepare(
      "SELECT last_customer_at,last_activity_at,latest_reply_cursor FROM thread WHERE id=?",
    )
      .bind(threadId)
      .first(),
  ).toEqual({ last_customer_at: at, last_activity_at: at, latest_reply_cursor: 0 });
});

it.each([
  { stored: { text: "Original", translate: "my" }, message: false, sent: "Other wording" },
  { stored: { text: "Original", translate: "off" }, message: false, sent: "Other wording" },
  { stored: { text: "Original", translate: "my" }, message: false, sent: "Original" },
  { stored: { text: "Original", translate: "my" }, message: true, sent: "Original" },
])(
  "never publishes over a reply the previous Worker accepts mid-request: $stored.translate, message $message, sends $sent",
  async ({ stored, message, sent }) => {
    const { threadId } = await createCustomerFixture();
    const messageId = `msg_agent_${await sha256Hex(JSON.stringify(["reply/v2", inboxId, "raced"]))}`;
    const oldWorkerAccepts = async () => {
      await env.DB.prepare(
        `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
         VALUES (?,?,?,?,'raced',?,'{}',1)`,
      )
        .bind(messageId, workspaceId, inboxId, threadId, JSON.stringify({ threadId, ...stored }))
        .run();
      if (message) {
        await env.DB.prepare(
          `INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,
            original_text,reply_translation,reply_translation_request,processing_status,customer_availability,accepted_at)
           VALUES (?1,?2,?3,?4,?1,'operator_to_customer','agent',?5,?6,?6,'processing','pending',1)`,
        )
          .bind(messageId, workspaceId, inboxId, threadId, stored.text, stored.translate)
          .run();
      }
    };
    let accepted = false;
    const DB = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        if (!accepted) {
          accepted = true;
          await oldWorkerAccepts();
        }
        return env.DB.batch(statements);
      },
    } as unknown as D1Database;

    const response = await createHttpApp().request(
      `/v1/agent/threads/${threadId}/replies`,
      replyRequest(sent, "raced"),
      await agentEnv(DB),
    );
    expect(accepted).toBe(true);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: { message: "Idempotency key belongs to another immutable reply" },
    });
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM message WHERE customer_availability='available'",
      ).first("n"),
    ).toBe(0);
  },
);
