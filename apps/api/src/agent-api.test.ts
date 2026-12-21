import { env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  createCustomerFixture,
  createTestEnv,
  seedTopology,
  TEST_ORIGIN,
  TEST_TOPOLOGY,
} from "../test/fixtures";
import { sha256Hex } from "./domain/crypto";
import type { Env } from "./env";
import { createHttpApp } from "./http";

const token = "test-only-agent-token-not-a-production-secret";
let apiEnv: Env;
const app = createHttpApp();

beforeEach(async () => {
  await seedTopology();
  apiEnv = createTestEnv({
    [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: await sha256Hex(token),
    [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function request(path: string, body?: unknown, overrides: Partial<Env> = {}) {
  return app.request(
    `/v1/agent${path}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    { ...apiEnv, ...overrides },
  );
}

async function customerMessage(threadId: string, text = "Please help", at = Date.now()) {
  const id = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO message (
        id, workspace_id, inbox_id, thread_id, client_message_id, workflow_instance_id,
        direction, original_text, customer_visible_text, operator_visible_text,
        accepted_at, processing_status, customer_availability, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'customer_to_operator', ?, ?, ?, ?, 'succeeded', 'available', ?, ?)`,
    ).bind(
      id,
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      threadId,
      id,
      id,
      text,
      text,
      text,
      at,
      at,
      at,
    ),
    env.DB.prepare(
      `INSERT INTO customer_transcript_entry (
        workspace_id, inbox_id, thread_id, message_id, processing_generation, event_kind, event_at
      ) VALUES (?, ?, ?, ?, 1, 'available', ?)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, threadId, id, at),
    env.DB.prepare(
      `UPDATE thread
       SET last_activity_at = max(last_activity_at, ?),
           updated_at = max(updated_at, ?),
           last_customer_at = CASE WHEN last_customer_at IS NULL THEN ? ELSE max(last_customer_at, ?) END
       WHERE id = ? AND workspace_id = ? AND inbox_id = ?`,
    ).bind(at, at, at, at, threadId, TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
  ]);
}

it("authenticates a hashed token without Origin and rejects absent, wrong, raw, reused and disabled credentials", async () => {
  expect((await request("/threads")).status).toBe(200);
  for (const authorization of [
    undefined,
    "Bearer wrong",
    "Basic nope",
    `Bearer ${await sha256Hex(token)}`,
  ]) {
    const response = await app.request(
      "/v1/agent/threads",
      { headers: authorization ? { authorization } : {} },
      apiEnv,
    );
    expect(response.status).toBe(401);
  }
  expect(
    (
      await request("/threads", undefined, {
        AGENT_TOKEN_other: await sha256Hex(token),
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await request("/threads", undefined, {
        [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: token,
      })
    ).status,
  ).toBe(401);
  const response = await app.request(
    "/v1/agent/threads",
    { headers: { authorization: `Bearer ${token}`, origin: "https://unlisted.example" } },
    apiEnv,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("access-control-allow-origin")).toBeNull();
  await env.DB.prepare("UPDATE inbox SET status='disabled'").run();
  expect((await request("/threads")).status).toBe(401);
});

it("rate limits per token", async () => {
  await env.DB.prepare("INSERT INTO agent_rate_limit VALUES (?,?,120)")
    .bind(await sha256Hex(token), Math.floor(Date.now() / 60000))
    .run();
  expect((await request("/threads")).status).toBe(429);
  await env.DB.prepare("UPDATE agent_rate_limit SET window=window-1").run();
  expect((await request("/threads")).status).toBe(200);
});

it("lists open and closed threads with denormalized activity timestamps and stable cursor pages", async () => {
  const first = await createCustomerFixture();
  const second = await createCustomerFixture();
  const closed = await createCustomerFixture();
  const firstAt = Date.now() - 2_000;
  await customerMessage(first.threadId, "First question", firstAt);
  await customerMessage(second.threadId, "Second question", Date.now() - 1_000);
  await env.DB.prepare("UPDATE thread SET status='closed', closed_at=? WHERE id=?")
    .bind(Date.now(), closed.threadId)
    .run();

  const replyResponse = await request(`/threads/${first.threadId}/replies`, {
    text: "Answer",
    idempotencyKey: "list-reply-1",
  });
  expect(replyResponse.status).toBe(202);

  const openPage1 = await (
    await request("/threads?state=open&limit=1")
  ).json<{
    threads: Array<Record<string, unknown> & { id: string; visitor: { email: string } }>;
    nextCursor: string;
  }>();
  expect(openPage1.threads).toHaveLength(1);
  expect(openPage1.threads[0]?.id).toBe(first.threadId);
  expect(openPage1.threads[0]?.visitor.email).toContain("@example.test");
  expect(openPage1.threads[0]?.lastCustomerAt).toBe(new Date(firstAt).toISOString());
  expect(openPage1.threads[0]?.lastOperatorAt).toBeNull();
  expect(openPage1.threads[0]?.lastAgentAt).not.toBeNull();
  expect(openPage1.threads[0]?.discordThreadUrl).toBeNull();
  expect(openPage1.threads[0]).not.toHaveProperty("agentCursor");
  expect(openPage1.threads[0]).not.toHaveProperty("acknowledgedCursor");
  expect(openPage1.threads[0]).not.toHaveProperty("claimedBy");
  expect(openPage1.threads[0]).not.toHaveProperty("claimExpiresAt");

  const openPage2 = await (
    await request(`/threads?state=open&limit=1&cursor=${encodeURIComponent(openPage1.nextCursor)}`)
  ).json<{ threads: Array<{ id: string }>; nextCursor: string | null }>();
  expect(openPage2.threads.map((t) => t.id)).toEqual([second.threadId]);
  expect(openPage2.nextCursor).toBeNull();

  const closedList = await (
    await request("/threads?state=closed")
  ).json<{ threads: Array<{ id: string; state: string }> }>();
  expect(closedList.threads.map((t) => [t.id, t.state])).toEqual([[closed.threadId, "closed"]]);

  expect((await request("/threads?cursor=invalid")).status).toBe(400);
});

it("reads a thread transcript paged by row_id with empty translation arrays and null discordThreadUrl", async () => {
  const first = await createCustomerFixture();
  await customerMessage(first.threadId, "First question", Date.now() - 2_000);
  expect(
    (
      await request(`/threads/${first.threadId}/replies`, {
        text: "Answer",
        idempotencyKey: "read-reply-1",
      })
    ).status,
  ).toBe(202);

  const read = await (
    await request(`/threads/${first.threadId}?limit=1`)
  ).json<{
    messages: Array<{
      rowId: number;
      originalText: string;
      translations: unknown[];
      onDemandTranslations: unknown[];
    }>;
    through: string;
    nextCursor: string;
    discordThreadUrl: string | null;
    visitor: unknown;
  }>();
  expect(read.messages).toHaveLength(1);
  expect(read.messages[0]?.originalText).toBe("First question");
  expect(read.messages[0]?.translations).toEqual([]);
  expect(read.messages[0]?.onDemandTranslations).toEqual([]);
  expect(read.discordThreadUrl).toBeNull();
  expect(read.through).toBe(String(read.messages[0]!.rowId));
  expect(read.nextCursor).toBe(String(read.messages[0]!.rowId));
  expect(read).not.toHaveProperty("notes");

  const rest = await (
    await request(`/threads/${first.threadId}?cursor=${read.nextCursor}`)
  ).json<{
    messages: Array<{ rowId: number; customerVisibleText: string }>;
    through: string;
    nextCursor: string | null;
  }>();
  expect(rest.messages).toHaveLength(1);
  expect(rest.messages[0]?.customerVisibleText).toBe("Answer");
  expect(rest.through).toBe(String(rest.messages[0]!.rowId));
  expect(rest.nextCursor).toBeNull();

  const empty = await (
    await request(`/threads/${first.threadId}?cursor=${rest.through}`)
  ).json<{ messages: unknown[]; through: string; nextCursor: string | null }>();
  expect(empty.messages).toEqual([]);
  expect(empty.through).toBe(rest.through);
  expect(empty.nextCursor).toBeNull();
});

it("isolates reads, replies, and attachments from another inbox", async () => {
  const customer = await createCustomerFixture();
  await env.DB.prepare(
    "INSERT INTO inbox(id,workspace_id,product_id,name) VALUES ('other',?,?, 'Other')",
  )
    .bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.productId)
    .run();
  apiEnv = {
    ...apiEnv,
    [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: undefined,
    AGENT_TOKEN_other: await sha256Hex(token),
  };
  expect((await (await request("/threads")).json<{ threads: unknown[] }>()).threads).toEqual([]);
  expect((await request(`/threads/${customer.threadId}`)).status).toBe(404);
  expect(
    (
      await request(`/threads/${customer.threadId}/replies`, {
        text: "No",
        idempotencyKey: "no",
      })
    ).status,
  ).toBe(404);
  expect(
    (await request(`/threads/${customer.threadId}/attachments/att_${"a".repeat(64)}`)).status,
  ).toBe(404);
});

it("returns 404 for removed agent routes", async () => {
  const { threadId } = await createCustomerFixture();
  for (const [suffix, body] of [
    ["notes", { kind: "reasoning", text: "Private", idempotencyKey: "n1" }],
    ["ack", { through: "0" }],
    ["claim", { leaseSeconds: 30 }],
    ["release", {}],
    ["close", {}],
    ["reopen", {}],
    ["replies/msg_agent_missing/approve", {}],
  ] as const) {
    expect((await request(`/threads/${threadId}/${suffix}`, body)).status).toBe(404);
  }
});

it("publishes replies atomically once on repeated idempotencyKey, conflicts on payload or thread mismatch, and schedules reply email", async () => {
  const customer = await createCustomerFixture();
  const other = await createCustomerFixture();
  await env.DB.prepare("UPDATE inbox SET email_config=?")
    .bind(
      JSON.stringify({
        from: "support@example.test",
        name: "Example",
        replyDomain: "example.test",
        unreadDelaySeconds: 600,
      }),
    )
    .run();

  const body = { text: "Your answer", idempotencyKey: "send-once" };
  const path = `/threads/${customer.threadId}/replies`;
  const response = await request(path, body);
  expect(response.status).toBe(202);
  const first = await response.json<{
    messageId: string;
    status: string;
    acceptance: string;
    workflowStatus: string | null;
    processingStatus: string | null;
    failureCode: string | null;
  }>();
  expect(first).toEqual({
    messageId: expect.stringMatching(/^msg_agent_/),
    status: "available",
    acceptance: "created",
    workflowStatus: null,
    processingStatus: "succeeded",
    failureCode: null,
  });

  const replay = await request(path, { ...body, mode: "send", translate: "off" });
  expect(replay.status).toBe(202);
  expect(await replay.json()).toEqual({
    ...first,
    acceptance: "existing",
  });

  expect((await request(path, { ...body, text: "Changed" })).status).toBe(409);
  expect((await request(`/threads/${other.threadId}/replies`, body)).status).toBe(409);

  expect(await env.DB.prepare("SELECT count(*) n FROM agent_reply").first("n")).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM message WHERE thread_id=? AND direction='operator_to_customer'",
    )
      .bind(customer.threadId)
      .first("n"),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT author_kind,author_name,customer_visible_text,processing_status,customer_availability FROM message WHERE id=?",
    )
      .bind(first.messageId)
      .first(),
  ).toEqual({
    author_kind: "agent",
    author_name: "Helper",
    customer_visible_text: "Your answer",
    processing_status: "succeeded",
    customer_availability: "available",
  });
  expect(
    await env.DB.prepare("SELECT count(*) n FROM email_delivery WHERE message_id=?")
      .bind(first.messageId)
      .first("n"),
  ).toBe(1);

  const threadMeta = await env.DB.prepare(
    "SELECT last_agent_at, latest_reply_cursor FROM thread WHERE id=?",
  )
    .bind(customer.threadId)
    .first<{ last_agent_at: number | null; latest_reply_cursor: number }>();
  expect(threadMeta?.last_agent_at).not.toBeNull();
  expect(threadMeta?.latest_reply_cursor).toBeGreaterThan(0);

  const read = await app.request(
    `/v1/threads/${customer.threadId}/messages`,
    { headers: { origin: TEST_ORIGIN, authorization: `Bearer ${customer.sessionToken}` } },
    apiEnv,
  );
  expect(await read.text()).toContain("Your answer");
});

it("returns 400 when translate is supplied with any value other than off", async () => {
  const { threadId } = await createCustomerFixture();
  const path = `/threads/${threadId}/replies`;
  for (const translate of ["fr", "customer", "Burmese"]) {
    const response = await request(path, {
      text: "Answer",
      idempotencyKey: `translate-${translate}`,
      translate,
    });
    expect(response.status).toBe(400);
    const body = await response.json<{ error: { message: string } }>();
    expect(body.error.message.toLowerCase()).toContain("translation");
  }
  expect(await env.DB.prepare("SELECT count(*) n FROM agent_reply").first("n")).toBe(0);
});

it("rejects replies on a closed thread", async () => {
  const { threadId } = await createCustomerFixture();
  await env.DB.prepare("UPDATE thread SET status='closed', closed_at=? WHERE id=?")
    .bind(Date.now(), threadId)
    .run();
  const response = await request(`/threads/${threadId}/replies`, {
    text: "Too late",
    idempotencyKey: "closed-thread",
  });
  expect(response.status).toBe(409);
});

it("returns only this visitor's configured PostHog activity and keeps provider errors explicit", async () => {
  const { threadId } = await createCustomerFixture();
  const visit = await env.DB.prepare(
    "SELECT v.posthog_distinct_id FROM visitor v JOIN thread t ON t.visitor_id=v.id WHERE t.id=?",
  )
    .bind(threadId)
    .first<{ posthog_distinct_id: string }>();
  const posthog = vi.fn<typeof fetch>(async (_url, init) => {
    if (typeof init?.body !== "string") {
      throw new Error("Expected JSON request");
    }
    expect(JSON.parse(init.body).variables.respondkit_distinct_id).toBe(visit!.posthog_distinct_id);
    return Response.json({
      columns: [
        "uuid",
        "timestamp",
        "event",
        "distinct_id",
        "page_path",
        "surface",
        "app_version",
        "error_code",
        "error_type",
        "input_type",
        "pipeline_mode",
      ],
      results: [
        [
          "event-1",
          new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
          "$pageview",
          visit!.posthog_distinct_id,
          "/export?private=value",
          null,
          null,
          null,
          null,
          null,
          null,
        ],
      ],
      endpoint_version: 1,
    });
  });
  vi.stubGlobal("fetch", posthog);
  const config = {
    POSTHOG_ACTIVITY_INBOXES: JSON.stringify({
      [TEST_TOPOLOGY.inboxId]: {
        host: "https://eu.posthog.com",
        projectId: 123,
        endpoint: "activity",
        version: 1,
      },
    }),
    [`POSTHOG_API_KEY_${TEST_TOPOLOGY.inboxId}`]: "test-only",
  };
  const read = await (
    await request(`/threads/${threadId}`, undefined, config)
  ).json<{ activity: { events: Array<{ path: string }> } }>();
  expect(read.activity.events[0]?.path).toBe("/export");
  expect(posthog).toHaveBeenCalledTimes(1);
  posthog.mockResolvedValue(Response.json({}, { status: 403 }));
  const failed = await (
    await request(`/threads/${threadId}`, undefined, config)
  ).json<{ activity: { error: string } }>();
  expect(failed.activity.error).toContain("HTTP 403");
});

it("lists a message's attachments with the agent's download path, and serves them only to that inbox's agent in that thread", async () => {
  const { threadId } = await createCustomerFixture();
  const other = await createCustomerFixture();
  await customerMessage(threadId, "Here is a screenshot");
  const message = await env.DB.prepare(
    "SELECT m.id,t.visitor_id FROM message m JOIN thread t ON t.id=m.thread_id WHERE m.thread_id=? ORDER BY m.row_id DESC LIMIT 1",
  )
    .bind(threadId)
    .first<{ id: string; visitor_id: string }>();
  const attachmentId = `att_${"a".repeat(64)}`;
  const key = `${TEST_TOPOLOGY.workspaceId}/${TEST_TOPOLOGY.inboxId}/${attachmentId}`;
  const bucket = (env as unknown as { ATTACHMENTS: R2Bucket }).ATTACHMENTS;
  await bucket.put(key, "jpeg-bytes");
  await env.DB.prepare(`INSERT INTO attachment
    (id,workspace_id,inbox_id,visitor_id,object_key,download_token,download_url,name,content_type,size,upload_id,part_size,status,message_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,'',1,'ready',?)`)
    .bind(
      attachmentId,
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      message!.visitor_id,
      key,
      "b".repeat(64),
      `https://api.example/v1/files/${"b".repeat(64)}`,
      "touch.jpg",
      "image/jpeg",
      10,
      message!.id,
    )
    .run();
  const listed = {
    id: attachmentId,
    name: "touch.jpg",
    contentType: "image/jpeg",
    size: 10,
    downloadUrl: `https://api.example/v1/files/${"b".repeat(64)}`,
  };
  await env.DB.prepare("UPDATE message SET attachments=? WHERE id=?")
    .bind(JSON.stringify([listed]), message!.id)
    .run();
  const runtime = { ATTACHMENTS: bucket } as Partial<Env>;

  const read = await (
    await request(`/threads/${threadId}`, undefined, runtime)
  ).json<{
    messages: Array<{ id: string; attachments: unknown[] }>;
  }>();
  const path = `/v1/agent/threads/${threadId}/attachments/${attachmentId}`;
  expect(read.messages.find((m) => m.id === message!.id)!.attachments).toEqual([
    { ...listed, agentDownloadPath: path },
  ]);

  const download = await request(
    `/threads/${threadId}/attachments/${attachmentId}`,
    undefined,
    runtime,
  );
  expect(download.status).toBe(200);
  expect(download.headers.get("content-type")).toBe("application/octet-stream");
  expect(download.headers.get("x-attachment-content-type")).toBe("image/jpeg");
  expect(download.headers.get("content-disposition")).toContain("touch.jpg");
  expect(await download.text()).toBe("jpeg-bytes");

  expect(
    (await request(`/threads/${other.threadId}/attachments/${attachmentId}`, undefined, runtime))
      .status,
  ).toBe(404);
  expect(
    (await request(`/threads/${threadId}/attachments/att_${"c".repeat(64)}`, undefined, runtime))
      .status,
  ).toBe(404);
  expect(
    (
      await app.request(
        `/v1/agent/threads/${threadId}/attachments/${attachmentId}`,
        {},
        { ...apiEnv, ...runtime },
      )
    ).status,
  ).toBe(401);
});

it("handles concurrent POST /v1/agent/threads/:id/replies with the same idempotencyKey once", async () => {
  const { threadId } = await createCustomerFixture();
  const payload = { text: "Concurrent reply", idempotencyKey: "concurrent-send" };
  const [first, second] = await Promise.all([
    request(`/threads/${threadId}/replies`, payload),
    request(`/threads/${threadId}/replies`, payload),
  ]);
  expect(first.status).toBe(202);
  expect(second.status).toBe(202);
  const firstBody = await first.json<{ messageId: string; status: string }>();
  const secondBody = await second.json<{ messageId: string; status: string }>();
  expect(firstBody.messageId).toBe(secondBody.messageId);
  expect(firstBody.status).toBe("available");
  expect(secondBody.status).toBe("available");

  expect(await env.DB.prepare("SELECT count(*) n FROM agent_reply").first("n")).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM message WHERE thread_id=? AND direction='operator_to_customer'",
    )
      .bind(threadId)
      .first("n"),
  ).toBe(1);
});

it("materializes or recovers legacy agent_reply rows on replay while blocking closed threads and mismatched/translated requests", async () => {
  const openCustomer = await createCustomerFixture();
  const closedCustomer = await createCustomerFixture();
  await env.DB.prepare("UPDATE inbox SET email_config=? WHERE id=?")
    .bind(
      JSON.stringify({
        from: "support@example.test",
        name: "Example",
        replyDomain: "example.test",
        unreadDelaySeconds: 600,
      }),
      TEST_TOPOLOGY.inboxId,
    )
    .run();
  await env.DB.prepare("UPDATE thread SET status='closed', closed_at=? WHERE id=?")
    .bind(Date.now(), closedCustomer.threadId)
    .run();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
       VALUES ('msg_agent_missing_open',?,?,?,'idem_missing_open',?,'{}',1000)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      openCustomer.threadId,
      JSON.stringify({
        threadId: openCustomer.threadId,
        text: "Recovered missing",
        translate: "off",
      }),
    ),
    env.DB.prepare(
      `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
       VALUES ('msg_agent_missing_closed',?,?,?,'idem_missing_closed',?,'{}',1000)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      closedCustomer.threadId,
      JSON.stringify({
        threadId: closedCustomer.threadId,
        text: "Closed missing",
        translate: "off",
      }),
    ),
    env.DB.prepare(
      `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
       VALUES ('msg_agent_missing_translated',?,?,?,'idem_missing_si',?,'{}',1000)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      openCustomer.threadId,
      JSON.stringify({
        threadId: openCustomer.threadId,
        text: "Original English",
        translate: "Sinhala",
      }),
    ),
    env.DB.prepare(
      `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
       VALUES ('msg_agent_legacy_proc',?,?,?,'idem_legacy_proc',?,'{}',1100)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      openCustomer.threadId,
      JSON.stringify({
        threadId: openCustomer.threadId,
        text: "Stuck agent reply",
        translate: "off",
      }),
    ),
    env.DB.prepare(
      `INSERT INTO message(
         id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,author_name,
         original_text,reply_translation,reply_translation_request,customer_visible_text,operator_visible_text,
         accepted_at,processing_generation,processing_status,customer_availability,created_at,updated_at
       ) VALUES ('msg_agent_legacy_proc',?,?,?,'wf_legacy_proc','operator_to_customer','agent','Helper','Stuck agent reply','off','off',NULL,'Stuck agent reply',1100,1,'processing','pending',1100,1100)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openCustomer.threadId),
    env.DB.prepare(
      `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
       VALUES ('msg_agent_legacy_fail',?,?,?,'idem_legacy_fail',?,'{}',1200)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      closedCustomer.threadId,
      JSON.stringify({
        threadId: closedCustomer.threadId,
        text: "Failed agent reply",
        translate: "off",
      }),
    ),
    env.DB.prepare(
      `INSERT INTO message(
         id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,author_name,
         original_text,reply_translation,reply_translation_request,customer_visible_text,operator_visible_text,
         accepted_at,processing_generation,processing_status,customer_availability,failure_stage,failure_code,created_at,updated_at
       ) VALUES ('msg_agent_legacy_fail',?,?,?,'wf_legacy_fail','operator_to_customer','agent','Helper','Failed agent reply','off','off',NULL,'Failed agent reply',1200,1,'failed','not_available','publish','publish_failed',1200,1200)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, closedCustomer.threadId),
  ]);

  expect(
    (
      await request(`/threads/${closedCustomer.threadId}/replies`, {
        text: "Closed missing",
        idempotencyKey: "idem_missing_closed",
      })
    ).status,
  ).toBe(409);
  expect(
    await env.DB.prepare("SELECT id FROM message WHERE id='msg_agent_missing_closed'").first(),
  ).toBeNull();

  expect(
    (
      await request(`/threads/${openCustomer.threadId}/replies`, {
        text: "Original English",
        idempotencyKey: "idem_missing_si",
      })
    ).status,
  ).toBe(409);
  expect(
    await env.DB.prepare("SELECT id FROM message WHERE id='msg_agent_missing_translated'").first(),
  ).toBeNull();

  expect(
    (
      await request(`/threads/${openCustomer.threadId}/replies`, {
        text: "Different text",
        idempotencyKey: "idem_missing_open",
      })
    ).status,
  ).toBe(409);
  expect(
    await env.DB.prepare("SELECT id FROM message WHERE id='msg_agent_missing_open'").first(),
  ).toBeNull();

  const materialized = await request(`/threads/${openCustomer.threadId}/replies`, {
    text: "Recovered missing",
    idempotencyKey: "idem_missing_open",
  });
  expect(materialized.status).toBe(202);
  expect(await materialized.json()).toEqual({
    messageId: "msg_agent_missing_open",
    status: "available",
    acceptance: "existing",
    workflowStatus: null,
    processingStatus: "succeeded",
    failureCode: null,
  });
  expect(
    await env.DB.prepare(
      "SELECT customer_visible_text,processing_status,customer_availability FROM message WHERE id='msg_agent_missing_open'",
    ).first(),
  ).toEqual({
    customer_visible_text: "Recovered missing",
    processing_status: "succeeded",
    customer_availability: "available",
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM email_delivery WHERE message_id='msg_agent_missing_open'",
    ).first("n"),
  ).toBe(1);

  const healedProc = await request(`/threads/${openCustomer.threadId}/replies`, {
    text: "Stuck agent reply",
    idempotencyKey: "idem_legacy_proc",
  });
  expect(healedProc.status).toBe(202);
  expect(await healedProc.json()).toEqual({
    messageId: "msg_agent_legacy_proc",
    status: "available",
    acceptance: "existing",
    workflowStatus: null,
    processingStatus: "succeeded",
    failureCode: null,
  });
  expect(
    await env.DB.prepare(
      "SELECT processing_generation,processing_status,customer_availability,customer_visible_text FROM message WHERE id='msg_agent_legacy_proc'",
    ).first(),
  ).toEqual({
    processing_generation: 2,
    processing_status: "succeeded",
    customer_availability: "available",
    customer_visible_text: "Stuck agent reply",
  });
  const procCursor = await env.DB.prepare(
    "SELECT row_id FROM customer_transcript_entry WHERE message_id='msg_agent_legacy_proc' AND processing_generation=2 AND event_kind='available'",
  ).first<{ row_id: number }>();
  expect(procCursor?.row_id).toBeGreaterThan(0);
  expect(
    await env.DB.prepare("SELECT latest_reply_cursor FROM thread WHERE id=?")
      .bind(openCustomer.threadId)
      .first("latest_reply_cursor"),
  ).toBe(procCursor!.row_id);

  expect(
    (
      await request(`/threads/${closedCustomer.threadId}/replies`, {
        text: "Failed agent reply",
        idempotencyKey: "idem_legacy_fail",
      })
    ).status,
  ).toBe(409);
  expect(
    await env.DB.prepare(
      "SELECT processing_status FROM message WHERE id='msg_agent_legacy_fail'",
    ).first("processing_status"),
  ).toBe("failed");

  await env.DB.prepare("UPDATE thread SET status='open', closed_at=NULL WHERE id=?")
    .bind(closedCustomer.threadId)
    .run();
  const healedFail = await request(`/threads/${closedCustomer.threadId}/replies`, {
    text: "Failed agent reply",
    idempotencyKey: "idem_legacy_fail",
  });
  expect(healedFail.status).toBe(202);
  expect(await healedFail.json()).toEqual({
    messageId: "msg_agent_legacy_fail",
    status: "available",
    acceptance: "existing",
    workflowStatus: null,
    processingStatus: "succeeded",
    failureCode: null,
  });
  expect(
    await env.DB.prepare(
      "SELECT processing_generation,processing_status,customer_availability,failure_stage,failure_code FROM message WHERE id='msg_agent_legacy_fail'",
    ).first(),
  ).toEqual({
    processing_generation: 2,
    processing_status: "succeeded",
    customer_availability: "available",
    failure_stage: null,
    failure_code: null,
  });
});
