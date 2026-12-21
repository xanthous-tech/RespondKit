import { CreateClientSessionResponseV1Schema } from "@respondkit/protocol";
import { env } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { createTestEnv, seedTopology, TEST_ORIGIN, TEST_TOPOLOGY } from "../test/fixtures";
import { identityToken, IDENTITY_TEST_KEY } from "../test/identity";
import { runScheduledEmailDelivery } from "./backend/boundary";
import { sha256Hex } from "./domain/crypto";
import type { Env } from "./env";
import { createHttpApp } from "./http";

const FULL_SCAN_PATTERN =
  /\bSCAN (?:thread|message|customer_transcript_entry|attachment|email_delivery|visitor)\b/;

interface CapturedQuery {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly rowsRead: number;
}

function instrumentDatabase(database: D1Database) {
  const queries: CapturedQuery[] = [];
  let roundTrips = 0;

  const metaMap = new WeakMap<D1PreparedStatement, { sql: string; params: unknown[] }>();

  const record = (sqlText: string, params: readonly unknown[], result: unknown) => {
    const meta = (result as { meta?: { rows_read?: number } } | null)?.meta;
    queries.push({
      sql: sqlText,
      params: [...params],
      rowsRead: typeof meta?.rows_read === "number" ? meta.rows_read : 0,
    });
  };

  const wrapStatement = (
    stmt: D1PreparedStatement,
    sqlText: string,
    params: unknown[],
  ): D1PreparedStatement => {
    const wrapped = {
      bind(...nextParams: unknown[]) {
        return wrapStatement(stmt.bind(...nextParams), sqlText, nextParams);
      },
      async first<T = unknown>(colName?: string) {
        roundTrips += 1;
        const result = await stmt.all<Record<string, unknown>>();
        record(sqlText, params, result);
        const firstRow = result.results[0];
        if (!firstRow) {
          return null;
        }
        return (colName === undefined ? firstRow : firstRow[colName]) as T;
      },
      async run<T = Record<string, unknown>>() {
        roundTrips += 1;
        const result = await stmt.run<T>();
        record(sqlText, params, result);
        return result;
      },
      async all<T = Record<string, unknown>>() {
        roundTrips += 1;
        const result = await stmt.all<T>();
        record(sqlText, params, result);
        return result;
      },
      async raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        roundTrips += 1;
        const rawResult = options?.columnNames
          ? await stmt.raw<T>({ columnNames: true })
          : await stmt.raw<T>();
        const probe = await stmt.all();
        record(sqlText, params, probe);
        return rawResult;
      },
    } as unknown as D1PreparedStatement;
    metaMap.set(wrapped, { sql: sqlText, params });
    return wrapped;
  };

  const db = {
    prepare(query: string) {
      return wrapStatement(database.prepare(query), query, []);
    },
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      roundTrips += 1;
      const unwrapped = statements.map((stmt) => {
        const entry = metaMap.get(stmt);
        if (!entry) {
          return stmt;
        }
        return database.prepare(entry.sql).bind(...entry.params);
      });
      const results = await database.batch<T>(unwrapped);
      for (const [index, stmt] of statements.entries()) {
        const entry = metaMap.get(stmt);
        if (entry) {
          record(entry.sql, entry.params, results[index]);
        }
      }
      return results;
    },
    exec(query: string) {
      return database.exec(query);
    },
    withSession(constraintOrBookmark?: string) {
      return database.withSession(constraintOrBookmark);
    },
    dump() {
      return database.dump();
    },
  } as D1Database;

  return {
    db,
    queries,
    getRoundTrips: () => roundTrips,
    totalRowsRead: () => queries.reduce((sum, item) => sum + item.rowsRead, 0),
    reset() {
      queries.length = 0;
      roundTrips = 0;
    },
  };
}

async function assertNoFullTableScans(queries: readonly CapturedQuery[]) {
  expect(queries.length).toBeGreaterThan(0);
  for (const query of queries) {
    const plan = (
      await env.DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .bind(...query.params)
        .all<{ detail: string }>()
    ).results.map((row) => row.detail);
    for (const detail of plan) {
      expect(detail, `Unexpected scan in query: ${query.sql}`).not.toMatch(FULL_SCAN_PATTERN);
    }
  }
}

beforeEach(async () => {
  await seedTopology();
});

it("avoids full table scans and bounds D1 rows_read across all hot endpoints and email delivery", async () => {
  const baseTs = 1_765_000_000_000;
  const statements: D1PreparedStatement[] = [];
  const push = (sqlText: string, ...params: unknown[]) => {
    statements.push(env.DB.prepare(sqlText).bind(...params));
  };

  push(
    "UPDATE inbox SET email_config = ? WHERE id = ?",
    JSON.stringify({
      from: "support@example.test",
      name: "Example",
      replyDomain: "reply.example.test",
      unreadDelaySeconds: 600,
    }),
    TEST_TOPOLOGY.inboxId,
  );
  push(
    "INSERT INTO inbox (id, workspace_id, product_id, name, status, default_locale, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 'en', ?, ?)",
    "inbox_sibling",
    TEST_TOPOLOGY.workspaceId,
    TEST_TOPOLOGY.productId,
    "Sibling Inbox",
    baseTs,
    baseTs,
  );
  push(
    "INSERT INTO workspace (id, slug, name, status, created_at, updated_at) VALUES (?, ?, ?, 'active', ?, ?)",
    "workspace_other",
    "other-workspace",
    "Other Workspace",
    baseTs,
    baseTs,
  );
  push(
    "INSERT INTO product (id, workspace_id, slug, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    "product_other",
    "workspace_other",
    "other-product",
    "Other Product",
    baseTs,
    baseTs,
  );
  push(
    "INSERT INTO inbox (id, workspace_id, product_id, name, status, default_locale, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', 'en', ?, ?)",
    "inbox_other",
    "workspace_other",
    "product_other",
    "Other Inbox",
    baseTs,
    baseTs,
  );

  let msgSeq = 0;
  const seedNoiseThreads = (spec: {
    prefix: string;
    workspaceId: string;
    inboxId: string;
    threadCount: number;
    messagesPerThread: number;
  }) => {
    const { prefix, workspaceId, inboxId, threadCount, messagesPerThread } = spec;
    for (let t = 1; t <= threadCount; t += 1) {
      const threadId = `${prefix}_thr_${String(t).padStart(2, "0")}`;
      const visitorId = `${prefix}_vis_${String(t).padStart(2, "0")}`;
      const activityAt = baseTs + t * 1000;
      push(
        "INSERT INTO visitor (id, workspace_id, inbox_id, installation_id, email, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        visitorId,
        workspaceId,
        inboxId,
        `inst_${threadId}`,
        `${threadId}@example.test`,
        baseTs,
        baseTs,
        activityAt,
      );
      push(
        "INSERT INTO thread (id, workspace_id, inbox_id, visitor_id, client_thread_id, status, latest_reply_cursor, created_at, updated_at, last_activity_at, last_customer_at, last_agent_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)",
        threadId,
        workspaceId,
        inboxId,
        visitorId,
        `client_${threadId}`,
        t,
        baseTs,
        activityAt,
        activityAt,
        activityAt - 500,
        activityAt,
      );
      const routeToken = `${prefix.slice(0, 8)}${String(t).padStart(24, "0")}`.slice(0, 32);
      push(
        "INSERT INTO thread_email_route (token, thread_id, recipient) VALUES (?, ?, ?)",
        routeToken,
        threadId,
        `${threadId}@example.test`,
      );
      for (let m = 1; m <= messagesPerThread; m += 1) {
        msgSeq += 1;
        const messageId = `msg_noise_${String(msgSeq).padStart(5, "0")}`;
        const isCustomer = m % 2 === 1;
        push(
          `INSERT INTO message (
            id, workspace_id, inbox_id, thread_id, client_message_id, workflow_instance_id,
            direction, author_kind, original_text, customer_visible_text, operator_visible_text,
            accepted_at, processing_status, customer_availability, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'noise', 'noise', 'noise', ?, 'succeeded', 'available', ?, ?)`,
          messageId,
          workspaceId,
          inboxId,
          threadId,
          isCustomer ? `cm_${messageId}` : null,
          messageId,
          isCustomer ? "customer_to_operator" : "operator_to_customer",
          isCustomer ? null : "agent",
          activityAt + m,
          activityAt + m,
          activityAt + m,
        );
        push(
          "INSERT INTO customer_transcript_entry (workspace_id, inbox_id, thread_id, message_id, processing_generation, event_kind, event_at) VALUES (?, ?, ?, ?, 1, 'available', ?)",
          workspaceId,
          inboxId,
          threadId,
          messageId,
          activityAt + m,
        );
        if (m === 1) {
          const attId = `att_${String(msgSeq).padStart(64, "0")}`;
          push(
            `INSERT INTO attachment (
              id, workspace_id, inbox_id, visitor_id, object_key, download_token, download_url,
              name, content_type, size, upload_id, part_size, status, message_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'f.txt', 'text/plain', 3, '', 1, 'ready', ?)`,
            attId,
            workspaceId,
            inboxId,
            visitorId,
            `key/${attId}`,
            String(msgSeq).padStart(64, "a"),
            `https://api.example.test/v1/files/${String(msgSeq).padStart(64, "a")}`,
            messageId,
          );
        }
        if (m === 2) {
          push(
            `INSERT INTO email_delivery (
              message_id, route_token, sender, reply_to, subject, body,
              status, updated_at, due_at, transcript_cursor
            ) VALUES (?, ?, 'support@example.test', ?, 'Subj', 'Noise', 'sent', ?, ?, 1)`,
            messageId,
            routeToken,
            `reply+${routeToken}@reply.example.test`,
            activityAt,
            activityAt,
          );
        }
      }
    }
  };

  seedNoiseThreads({
    prefix: "sib",
    workspaceId: TEST_TOPOLOGY.workspaceId,
    inboxId: "inbox_sibling",
    threadCount: 12,
    messagesPerThread: 16,
  });
  seedNoiseThreads({
    prefix: "for",
    workspaceId: "workspace_other",
    inboxId: "inbox_other",
    threadCount: 15,
    messagesPerThread: 20,
  });
  seedNoiseThreads({
    prefix: "tgt",
    workspaceId: TEST_TOPOLOGY.workspaceId,
    inboxId: TEST_TOPOLOGY.inboxId,
    threadCount: 6,
    messagesPerThread: 10,
  });

  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }

  const app = createHttpApp();
  const agentToken = "read-budget-agent-token";
  const sendMock = vi.fn().mockResolvedValue({ messageId: "email-sent-1" });
  const baseEnv: Env = {
    ...createTestEnv({
      EMAIL: { send: sendMock },
      ATTACHMENTS: (env as unknown as { ATTACHMENTS: R2Bucket }).ATTACHMENTS,
      IDENTITY_SIGNING_KEYS: JSON.stringify({ [TEST_TOPOLOGY.inboxId]: IDENTITY_TEST_KEY }),
    }),
    [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: await sha256Hex(agentToken),
    [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
  };

  const sessionRes = await app.request(
    "/v1/client/sessions",
    {
      method: "POST",
      headers: { origin: TEST_ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({
        inboxId: TEST_TOPOLOGY.inboxId,
        installationId: "install_budget_target",
        identityToken: await identityToken({ sub: "budget_user" }),
        context: { userId: "budget_user", email: "budget@example.test" },
      }),
    },
    baseEnv,
  );
  expect(sessionRes.status).toBe(201);
  const session = CreateClientSessionResponseV1Schema.parse(await sessionRes.json()).session;

  const threadRes = await app.request(
    "/v1/threads",
    {
      method: "POST",
      headers: {
        origin: TEST_ORIGIN,
        authorization: `Bearer ${session.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ clientThreadId: "client_thread_budget" }),
    },
    baseEnv,
  );
  expect(threadRes.status).toBe(201);
  const { thread } = await threadRes.json<{ thread: { id: string } }>();

  const readyAttachmentId = `att_${"f".repeat(64)}`;
  await env.DB.prepare(
    `INSERT INTO attachment (
      id, workspace_id, inbox_id, visitor_id, object_key, download_token, download_url,
      name, content_type, size, upload_id, part_size, status, message_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'doc.txt', 'text/plain', 3, '', 1, 'ready', NULL)`,
  )
    .bind(
      readyAttachmentId,
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      session.visitorId,
      `key/${readyAttachmentId}`,
      "e".repeat(64),
      `https://api.example.test/v1/files/${"e".repeat(64)}`,
    )
    .run();

  const probe = instrumentDatabase(env.DB);
  const probedEnv: Env = { ...baseEnv, DB: probe.db };
  const customerHeaders = {
    origin: TEST_ORIGIN,
    authorization: `Bearer ${session.token}`,
    "content-type": "application/json",
  };
  const agentHeaders = {
    authorization: `Bearer ${agentToken}`,
    "content-type": "application/json",
  };

  probe.reset();
  const sendCustomerRes = await app.request(
    `/v1/threads/${thread.id}/messages`,
    {
      method: "POST",
      headers: customerHeaders,
      body: JSON.stringify({
        clientMessageId: "cmsg_budget_1",
        text: "Budget customer message",
        attachmentIds: [readyAttachmentId],
      }),
    },
    probedEnv,
  );
  expect(sendCustomerRes.status).toBe(201);
  await assertNoFullTableScans(probe.queries);
  expect(probe.totalRowsRead()).toBeLessThan(60);

  probe.reset();
  const agentReplyRes = await app.request(
    `/v1/agent/threads/${thread.id}/replies`,
    {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        text: "Budget agent reply",
        idempotencyKey: "budget-reply-1",
      }),
    },
    probedEnv,
  );
  expect(agentReplyRes.status).toBe(202);
  await assertNoFullTableScans(probe.queries);
  expect(probe.totalRowsRead()).toBeLessThan(80);

  probe.reset();
  const statusesRes = await app.request(
    "/v1/thread-statuses",
    { headers: customerHeaders },
    probedEnv,
  );
  expect(statusesRes.status).toBe(200);
  await assertNoFullTableScans(probe.queries);
  expect(probe.getRoundTrips()).toBe(2);
  expect(
    probe.queries.some((q) => /\b(?:from|join)\s+"?customer_transcript_entry"?/i.test(q.sql)),
  ).toBe(false);
  expect(probe.queries.some((q) => /\b(?:from|join)\s+"?message"?\b/i.test(q.sql))).toBe(false);
  expect(probe.totalRowsRead()).toBeLessThan(30);

  probe.reset();
  const listThreadsRes = await app.request("/v1/threads", { headers: customerHeaders }, probedEnv);
  expect(listThreadsRes.status).toBe(200);
  await assertNoFullTableScans(probe.queries);
  expect(probe.getRoundTrips()).toBe(2);
  expect(probe.totalRowsRead()).toBeLessThan(30);

  probe.reset();
  const listMessagesRes = await app.request(
    `/v1/threads/${thread.id}/messages`,
    { headers: customerHeaders },
    probedEnv,
  );
  expect(listMessagesRes.status).toBe(200);
  await assertNoFullTableScans(probe.queries);
  expect(probe.getRoundTrips()).toBe(3);
  expect(probe.totalRowsRead()).toBeLessThan(40);

  probe.reset();
  const agentListPage1Res = await app.request(
    "/v1/agent/threads?state=open&limit=4",
    { headers: agentHeaders },
    probedEnv,
  );
  expect(agentListPage1Res.status).toBe(200);
  const agentPage1 = await agentListPage1Res.json<{ nextCursor: string }>();
  await assertNoFullTableScans(probe.queries);
  expect(probe.queries.some((q) => /\b(?:from|join)\s+"?discord_/i.test(q.sql))).toBe(false);
  expect(probe.queries.some((q) => /\b(?:from|join)\s+"?message"?\b/i.test(q.sql))).toBe(false);
  expect(probe.totalRowsRead()).toBeLessThan(40);

  probe.reset();
  const agentListPage2Res = await app.request(
    `/v1/agent/threads?state=open&limit=4&cursor=${encodeURIComponent(agentPage1.nextCursor)}`,
    { headers: agentHeaders },
    probedEnv,
  );
  expect(agentListPage2Res.status).toBe(200);
  await assertNoFullTableScans(probe.queries);
  expect(probe.totalRowsRead()).toBeLessThan(40);

  probe.reset();
  const agentThreadRes = await app.request(
    `/v1/agent/threads/${thread.id}`,
    { headers: agentHeaders },
    probedEnv,
  );
  expect(agentThreadRes.status).toBe(200);
  await assertNoFullTableScans(probe.queries);
  expect(probe.queries.some((q) => /\b(?:from|join)\s+"?message_translation"?/i.test(q.sql))).toBe(
    false,
  );
  expect(probe.queries.some((q) => /\b(?:from|join)\s+"?translation_job"?/i.test(q.sql))).toBe(
    false,
  );
  expect(probe.queries.some((q) => /\b(?:from|join)\s+"?discord_/i.test(q.sql))).toBe(false);
  expect(probe.totalRowsRead()).toBeLessThan(40);

  await env.DB.prepare("UPDATE email_delivery SET due_at = ? WHERE status = 'pending'")
    .bind(Date.now() - 1)
    .run();
  probe.reset();
  await runScheduledEmailDelivery(probedEnv);
  expect(sendMock).toHaveBeenCalledTimes(1);
  await assertNoFullTableScans(probe.queries);
  expect(probe.totalRowsRead()).toBeLessThan(60);
});
