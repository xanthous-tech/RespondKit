import { findThreadById, messages, threads, type ThreadRow } from "@respondkit/conversations";
import {
  customers,
  findInboxByPublicId,
  visitorCustomers,
  visitors,
  type InboxContext,
} from "@respondkit/workspaces";
import { and, asc, desc, eq, gt, lt, lte, or } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { activityConnection, ActivityError, fetchActivity } from "./activity-service";
import { createDatabase } from "./db";
import { enqueueReplyEmail } from "./email";
import type { Env } from "./env";
import { readBearerToken } from "./session";

export async function agentTokenHash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

interface AgentAuth {
  inbox: InboxContext;
  name: string;
}

async function authenticate(env: Env, authorization: string | undefined): Promise<AgentAuth> {
  const token = readBearerToken(authorization);
  if (!token || token.length > 1024) {
    throw new HTTPException(401, { message: "A valid agent bearer token is required" });
  }
  const hash = await agentTokenHash(token);
  const bytes = (value: string) =>
    Uint8Array.from(value.match(/../g)!, (pair) => parseInt(pair, 16));
  const supplied = bytes(hash);
  let inboxId: string | undefined;
  let matches = 0;
  for (const [key, value] of Object.entries(env)) {
    if (
      !key.startsWith("AGENT_TOKEN_") ||
      typeof value !== "string" ||
      !/^[a-f0-9]{64}$/.test(value)
    ) {
      continue;
    }
    if (
      (
        crypto.subtle as SubtleCrypto & { timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean }
      ).timingSafeEqual(supplied, bytes(value))
    ) {
      inboxId = key.slice("AGENT_TOKEN_".length);
      matches++;
    }
  }
  if (matches !== 1 || !inboxId) {
    throw new HTTPException(401, { message: "The agent credential is invalid" });
  }
  const inbox = await findInboxByPublicId(createDatabase(env.DB), inboxId);
  if (!inbox) {
    throw new HTTPException(401, { message: "The agent inbox is unavailable" });
  }
  const window = Math.floor(Date.now() / 60_000);
  const rate =
    await env.DB.prepare(`INSERT INTO agent_rate_limit(token_hash,window,count) VALUES (?,?,1)
    ON CONFLICT(token_hash) DO UPDATE SET window=excluded.window,
    count=CASE WHEN agent_rate_limit.window=excluded.window THEN agent_rate_limit.count+1 ELSE 1 END RETURNING count`)
      .bind(hash, window)
      .first<{ count: number }>();
  if (!rate || rate.count > 120) {
    throw new HTTPException(429, { message: "Agent rate limit exceeded; retry next minute" });
  }
  const name = z
    .string()
    .regex(/^[\p{L}\p{N} ._-]{1,80}$/u)
    .parse(env[`AGENT_NAME_${inboxId}`] || inboxId);
  return { inbox, name };
}

const threadQuerySchema = z.object({
  state: z.enum(["open", "closed"]).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const replySchema = z.object({
  text: z
    .string()
    .min(1)
    .max(6000)
    .refine((text) => text.trim().length > 0),
  idempotencyKey: z.string().min(1).max(128),
  translate: z.string().min(1).max(35).default("off"),
});

const storedRequestSchema = z.object({
  threadId: z.string(),
  text: z.string(),
  translate: z.string().default("off"),
});

function sameReplyRequest(
  storedJson: string,
  expected: { threadId: string; text: string; translate: string },
): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(storedJson);
  } catch {
    return false;
  }
  const parsed = storedRequestSchema.safeParse(raw);
  return (
    parsed.success &&
    parsed.data.threadId === expected.threadId &&
    parsed.data.text === expected.text &&
    parsed.data.translate === expected.translate
  );
}

async function requestJson(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.length > 32_000) {
    throw new HTTPException(400, { message: "Request is too large" });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HTTPException(400, { message: "Invalid JSON" });
  }
}

interface AgentReplyMessageScope {
  messageId: string;
  workspaceId: string;
  inboxId: string;
  threadId: string;
  nowMs: number;
}

function buildInsertAgentMessageStatement(
  env: Env,
  input: AgentReplyMessageScope & { authorName: string; text: string },
) {
  return env.DB.prepare(
    `INSERT INTO message(
       id,workspace_id,inbox_id,thread_id,client_message_id,workflow_instance_id,
       direction,attachments,author_kind,author_name,
       original_text,original_language,reply_translation,reply_translation_request,
       customer_visible_text,customer_visible_language,operator_visible_text,
       accepted_at,processing_generation,processing_status,customer_availability,
       operator_projection_status,discord_audit_status,created_at,updated_at
     )
     SELECT
       r.message_id,r.workspace_id,r.inbox_id,r.thread_id,NULL,r.message_id,
       'operator_to_customer','[]','agent',?,
       ?,NULL,'off','off',
       ?,NULL,?,
       ?,1,'succeeded','available',
       'not_applicable','not_applicable',?,?
     FROM agent_reply r
     JOIN thread t ON t.id=r.thread_id AND t.workspace_id=r.workspace_id AND t.inbox_id=r.inbox_id
     WHERE r.message_id=? AND r.workspace_id=? AND r.inbox_id=? AND r.thread_id=? AND t.status='open'
     ON CONFLICT DO NOTHING`,
  ).bind(
    input.authorName,
    input.text,
    input.text,
    input.text,
    input.nowMs,
    input.nowMs,
    input.nowMs,
    input.messageId,
    input.workspaceId,
    input.inboxId,
    input.threadId,
  );
}

function buildInsertAvailableTranscriptStatement(env: Env, input: AgentReplyMessageScope) {
  return env.DB.prepare(
    `INSERT INTO customer_transcript_entry(
       workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at
     )
     SELECT workspace_id,inbox_id,thread_id,id,processing_generation,'available',updated_at
     FROM message
     WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=?
       AND processing_status='succeeded'
       AND customer_availability='available'
       AND customer_visible_text IS NOT NULL
     ON CONFLICT DO NOTHING`,
  ).bind(input.messageId, input.workspaceId, input.inboxId, input.threadId);
}

function buildUpdateThreadAfterAgentReplyStatement(env: Env, input: AgentReplyMessageScope) {
  return env.DB.prepare(
    `UPDATE thread
     SET
       last_activity_at = max(last_activity_at, (
         SELECT accepted_at FROM message
         WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
       )),
       updated_at = max(updated_at, (
         SELECT updated_at FROM message
         WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
       )),
       last_agent_at = CASE
         WHEN last_agent_at IS NULL THEN (
           SELECT accepted_at FROM message
           WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
         )
         ELSE max(last_agent_at, (
           SELECT accepted_at FROM message
           WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
         ))
       END,
       latest_reply_cursor = max(
         latest_reply_cursor,
         coalesce((
           SELECT e.row_id FROM message m
           JOIN customer_transcript_entry e
             ON e.message_id = m.id
            AND e.processing_generation = m.processing_generation
            AND e.event_kind = 'available'
           WHERE m.id=?
           LIMIT 1
         ), latest_reply_cursor)
       )
     WHERE id=? AND workspace_id=? AND inbox_id=?
       AND EXISTS (
         SELECT 1 FROM message
         WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=?
       )`,
  ).bind(
    input.messageId,
    input.workspaceId,
    input.inboxId,
    input.threadId,
    input.messageId,
    input.workspaceId,
    input.inboxId,
    input.threadId,
    input.messageId,
    input.workspaceId,
    input.inboxId,
    input.threadId,
    input.messageId,
    input.workspaceId,
    input.inboxId,
    input.threadId,
    input.messageId,
    input.threadId,
    input.workspaceId,
    input.inboxId,
    input.messageId,
    input.workspaceId,
    input.inboxId,
    input.threadId,
  );
}

async function persistAgentReplyAtomically(
  env: Env,
  input: AgentReplyMessageScope & {
    idempotencyKey: string;
    canonicalRequest: string;
    authorName: string;
    text: string;
  },
): Promise<boolean> {
  const envelopeJson = JSON.stringify({
    messageId: input.messageId,
    workspaceId: input.workspaceId,
    inboxId: input.inboxId,
    threadId: input.threadId,
    acceptedAt: new Date(input.nowMs).toISOString(),
    originalText: input.text,
    authorKind: "agent",
    authorName: input.authorName,
  });

  const [insertedReply] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
       SELECT ?,workspace_id,inbox_id,id,?,?,?,?
       FROM thread WHERE id=? AND workspace_id=? AND inbox_id=? AND status='open'
       ON CONFLICT(inbox_id,idempotency_key) DO NOTHING
       RETURNING message_id`,
    ).bind(
      input.messageId,
      input.idempotencyKey,
      input.canonicalRequest,
      envelopeJson,
      input.nowMs,
      input.threadId,
      input.workspaceId,
      input.inboxId,
    ),
    buildInsertAgentMessageStatement(env, input),
    buildInsertAvailableTranscriptStatement(env, input),
    buildUpdateThreadAfterAgentReplyStatement(env, input),
  ]);

  return (insertedReply?.results?.length ?? 0) > 0;
}

async function materializeAgentReplyMessage(
  env: Env,
  input: AgentReplyMessageScope & { authorName: string; text: string },
): Promise<void> {
  await env.DB.batch([
    buildInsertAgentMessageStatement(env, input),
    buildInsertAvailableTranscriptStatement(env, input),
    buildUpdateThreadAfterAgentReplyStatement(env, input),
  ]);
}

async function recoverAgentReplyMessage(env: Env, input: AgentReplyMessageScope): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE message
       SET
         processing_generation = processing_generation + 1,
         customer_visible_text = coalesce(customer_visible_text, original_text),
         operator_visible_text = coalesce(operator_visible_text, original_text),
         processing_status = 'succeeded',
         customer_availability = 'available',
         failure_stage = NULL,
         failure_code = NULL,
         updated_at = ?
       WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=?
         AND (processing_status != 'succeeded' OR customer_availability != 'available')
         AND EXISTS (
           SELECT 1 FROM thread t
           WHERE t.id=? AND t.workspace_id=? AND t.inbox_id=? AND t.status='open'
         )`,
    ).bind(
      input.nowMs,
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
      input.threadId,
      input.workspaceId,
      input.inboxId,
    ),
    buildInsertAvailableTranscriptStatement(env, input),
    buildUpdateThreadAfterAgentReplyStatement(env, input),
  ]);
}

async function ensureAgentReplyAvailable(
  env: Env,
  db: ReturnType<typeof createDatabase>,
  input: {
    thread: ThreadRow;
    messageId: string;
    authorName: string;
    text: string;
  },
) {
  const loadMessage = () =>
    db.select().from(messages).where(eq(messages.id, input.messageId)).get();
  const existing = await loadMessage();
  if (existing?.processingStatus === "succeeded" && existing.customerAvailability === "available") {
    return existing;
  }
  if (input.thread.status !== "open") {
    throw new HTTPException(409, { message: "Thread is closed" });
  }
  const scope: AgentReplyMessageScope = {
    messageId: input.messageId,
    workspaceId: input.thread.workspaceId,
    inboxId: input.thread.inboxId,
    threadId: input.thread.id,
    nowMs: Date.now(),
  };
  if (!existing) {
    await materializeAgentReplyMessage(env, {
      ...scope,
      authorName: input.authorName,
      text: input.text,
    });
  } else {
    await recoverAgentReplyMessage(env, scope);
  }
  return loadMessage();
}

async function resolveExistingAgentReply(
  env: Env,
  db: ReturnType<typeof createDatabase>,
  input: {
    thread: ThreadRow;
    stored: { message_id: string; request_json: string };
    canonicalPayload: { threadId: string; text: string; translate: string };
    authorName: string;
    text: string;
  },
) {
  if (!sameReplyRequest(input.stored.request_json, input.canonicalPayload)) {
    throw new HTTPException(409, {
      message: "Idempotency key belongs to another immutable reply",
    });
  }
  const message = await ensureAgentReplyAvailable(env, db, {
    thread: input.thread,
    messageId: input.stored.message_id,
    authorName: input.authorName,
    text: input.text,
  });
  if (message?.customerAvailability === "available") {
    await enqueueReplyEmail(env, input.stored.message_id);
  }
  return {
    messageId: input.stored.message_id,
    status: message?.customerAvailability === "available" ? "available" : "accepted",
    acceptance: "existing" as const,
    workflowStatus: null,
    processingStatus: message?.processingStatus ?? null,
    failureCode: message?.failureCode ?? null,
  };
}

async function fetchThreadActivity(
  env: Env,
  inboxId: string,
  posthogDistinctId: string | null | undefined,
): Promise<unknown> {
  const configured = JSON.parse(env.POSTHOG_ACTIVITY_INBOXES ?? "{}");
  if (!Object.hasOwn(configured, inboxId)) {
    return null;
  }
  try {
    const apiKey = env[`POSTHOG_API_KEY_${inboxId}`];
    if (!apiKey || !posthogDistinctId) {
      throw new ActivityError("PostHog key or customer distinct ID is missing");
    }
    return await fetchActivity({
      connection: activityConnection(env, inboxId),
      apiKey,
      distinctId: posthogDistinctId,
      options: { count: 20, minutes: 10080, activityKind: "all" },
      end: Date.now(),
    });
  } catch (error) {
    if (!(error instanceof ActivityError)) {
      throw error;
    }
    return { error: error.message };
  }
}

export function createAgentApp() {
  const app = new Hono<{ Bindings: Env; Variables: { agent: AgentAuth } }>();
  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    c.set("agent", await authenticate(c.env, c.req.header("authorization")));
    await next();
  });

  app.get("/threads", async (c) => {
    const { inbox } = c.get("agent");
    const query = threadQuerySchema.parse(c.req.query());
    let cursor: { at: number; id: string } | undefined;
    if (query.cursor) {
      try {
        cursor = z
          .object({ at: z.number().int().nonnegative(), id: z.string().min(1).max(128) })
          .parse(JSON.parse(atob(query.cursor)));
      } catch {
        throw new HTTPException(400, { message: "Invalid thread cursor" });
      }
    }
    const db = createDatabase(c.env.DB);
    const rows = await db
      .select({
        thread: threads,
        visitor: visitors,
      })
      .from(threads)
      .innerJoin(
        visitors,
        and(
          eq(visitors.id, threads.visitorId),
          eq(visitors.inboxId, threads.inboxId),
          eq(visitors.workspaceId, threads.workspaceId),
        ),
      )
      .where(
        and(
          eq(threads.workspaceId, inbox.workspaceId),
          eq(threads.inboxId, inbox.inboxId),
          query.state ? eq(threads.status, query.state) : undefined,
          cursor
            ? and(
                lte(threads.lastActivityAt, new Date(cursor.at)),
                or(
                  lt(threads.lastActivityAt, new Date(cursor.at)),
                  and(eq(threads.lastActivityAt, new Date(cursor.at)), lt(threads.id, cursor.id)),
                ),
              )
            : undefined,
        ),
      )
      .orderBy(desc(threads.lastActivityAt), desc(threads.id))
      .limit(query.limit + 1);
    const page = rows.slice(0, query.limit);
    const last = page.at(-1)?.thread;
    return c.json({
      threads: page.map((row) => ({
        ...row.thread,
        state: row.thread.status,
        lastCustomerAt: row.thread.lastCustomerAt?.toISOString() ?? null,
        lastOperatorAt: row.thread.lastOperatorAt?.toISOString() ?? null,
        lastAgentAt: row.thread.lastAgentAt?.toISOString() ?? null,
        visitor: row.visitor,
        discordThreadUrl: null,
      })),
      nextCursor:
        rows.length > query.limit && last
          ? btoa(JSON.stringify({ at: last.lastActivityAt.getTime(), id: last.id }))
          : null,
    });
  });

  app.get("/threads/:id", async (c) => {
    const { inbox } = c.get("agent");
    const db = createDatabase(c.env.DB);
    const thread = await findThreadById(db, { ...inbox, threadId: c.req.param("id") });
    if (!thread) {
      throw new HTTPException(404, { message: "Thread not found" });
    }
    const query = z
      .object({
        cursor: z.coerce.number().int().nonnegative().default(0),
        limit: z.coerce.number().int().min(1).max(100).default(100),
      })
      .parse(c.req.query());
    const [visitorRow] = await db
      .select({
        visitor: visitors,
        verifiedUserId: customers.userId,
      })
      .from(visitors)
      .leftJoin(visitorCustomers, eq(visitorCustomers.visitorId, visitors.id))
      .leftJoin(customers, eq(customers.id, visitorCustomers.customerId))
      .where(eq(visitors.id, thread.visitorId))
      .limit(1);
    const visitor = visitorRow?.visitor;
    const fetched = await db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.workspaceId, inbox.workspaceId),
          eq(messages.inboxId, inbox.inboxId),
          eq(messages.threadId, thread.id),
          gt(messages.rowId, query.cursor),
        ),
      )
      .orderBy(asc(messages.rowId))
      .limit(query.limit + 1);
    const page = fetched.slice(0, query.limit);
    const lastRowId = page.at(-1)?.rowId;
    const activity = await fetchThreadActivity(c.env, inbox.inboxId, visitor?.posthogDistinctId);
    return c.json({
      thread: { ...thread, state: thread.status },
      visitor,
      verifiedUserId: visitorRow?.verifiedUserId ?? null,
      discordThreadUrl: null,
      messages: page.map((message) => ({
        ...message,
        attachments: (message.attachments ?? []).map((attachment) => ({
          ...attachment,
          agentDownloadPath: `/v1/agent/threads/${encodeURIComponent(thread.id)}/attachments/${encodeURIComponent(attachment.id)}`,
        })),
        translations: [],
        onDemandTranslations: [],
      })),
      through: String(lastRowId ?? query.cursor),
      nextCursor:
        fetched.length > query.limit && lastRowId !== undefined ? String(lastRowId) : null,
      activity,
    });
  });

  app.post("/threads/:id/replies", async (c) => {
    const auth = c.get("agent");
    const threadId = c.req.param("id");
    const db = createDatabase(c.env.DB);
    const thread = await findThreadById(db, { ...auth.inbox, threadId });
    if (!thread) {
      throw new HTTPException(404, { message: "Thread not found" });
    }
    const request = replySchema.parse(await requestJson(c.req.raw));
    if (request.translate !== "off") {
      throw new HTTPException(400, {
        message:
          "Backend translation has been removed; post translated text directly with translate omitted or 'off'",
      });
    }

    const canonicalPayload = {
      threadId,
      text: request.text,
      translate: "off",
    };
    const canonicalRequest = JSON.stringify(canonicalPayload);
    let stored = await c.env.DB.prepare(
      "SELECT message_id,request_json FROM agent_reply WHERE inbox_id=? AND idempotency_key=?",
    )
      .bind(auth.inbox.inboxId, request.idempotencyKey)
      .first<{ message_id: string; request_json: string }>();

    if (!stored) {
      if (thread.status !== "open") {
        throw new HTTPException(409, { message: "Thread is closed" });
      }
      const identity = await agentTokenHash(
        JSON.stringify(["reply/v2", auth.inbox.inboxId, request.idempotencyKey]),
      );
      const messageId = `msg_agent_${identity}`;
      const inserted = await persistAgentReplyAtomically(c.env, {
        messageId,
        workspaceId: auth.inbox.workspaceId,
        inboxId: auth.inbox.inboxId,
        threadId,
        idempotencyKey: request.idempotencyKey,
        canonicalRequest,
        authorName: auth.name,
        text: request.text,
        nowMs: Date.now(),
      });
      if (inserted) {
        await enqueueReplyEmail(c.env, messageId);
        return c.json(
          {
            messageId,
            status: "available",
            acceptance: "created",
            workflowStatus: null,
            processingStatus: "succeeded",
            failureCode: null,
          },
          202,
        );
      }
      stored = await c.env.DB.prepare(
        "SELECT message_id,request_json FROM agent_reply WHERE inbox_id=? AND idempotency_key=?",
      )
        .bind(auth.inbox.inboxId, request.idempotencyKey)
        .first<{ message_id: string; request_json: string }>();
      if (!stored) {
        throw new HTTPException(409, { message: "Thread is closed" });
      }
    }

    return c.json(
      await resolveExistingAgentReply(c.env, db, {
        thread,
        stored,
        canonicalPayload,
        authorName: auth.name,
        text: request.text,
      }),
      202,
    );
  });

  app.get("/threads/:id/attachments/:attachmentId", async (c) => {
    const { inbox } = c.get("agent");
    const threadId = c.req.param("id");
    const attachmentId = z
      .string()
      .regex(/^att_[a-f0-9]{64}$/)
      .parse(c.req.param("attachmentId"));
    const row = await c.env.DB.prepare(
      `SELECT a.object_key,a.name,a.content_type,a.size FROM attachment a JOIN message m ON m.id=a.message_id
       WHERE a.id=? AND a.inbox_id=? AND a.workspace_id=? AND a.status='ready' AND m.thread_id=? AND m.inbox_id=?`,
    )
      .bind(attachmentId, inbox.inboxId, inbox.workspaceId, threadId, inbox.inboxId)
      .first<{ object_key: string; name: string; content_type: string; size: number }>();
    if (!row) {
      throw new HTTPException(404, { message: "Attachment not found in this thread" });
    }
    if (!c.env.ATTACHMENTS) {
      throw new HTTPException(503, { message: "Attachments are not configured." });
    }
    const object = await c.env.ATTACHMENTS.get(row.object_key);
    if (!object) {
      throw new HTTPException(404, { message: "Attachment content is missing" });
    }
    return new Response(object.body, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(object.size),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(row.name).replace(/'/g, "%27")}`,
        "X-Attachment-Content-Type": row.content_type,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "private, no-store",
      },
    });
  });

  return app;
}
