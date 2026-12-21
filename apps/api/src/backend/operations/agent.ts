import type { InboxId, ThreadId } from "@respondkit/protocol";
import { Clock, Effect } from "effect";
import { z } from "zod";

import { parseActivityConnection } from "../../domain/activity";
import { buildAgentAttachmentHeaders } from "../../domain/attachments";
import { sha256Hex, timingSafeEqualHex } from "../../domain/crypto";
import { deriveAgentReplyMessageId } from "../../domain/identity";
import {
  decodeAgentThreadCursor,
  encodeAgentThreadCursor,
  sameAgentReplyRequest,
} from "../../domain/messages";
import { readBearerToken } from "../../domain/session";
import { Conflict, InvalidRequest, NotFound, RateLimited, Unauthorized } from "../errors";
import { AgentRepo } from "../repositories/agent";
import { AttachmentsRepo } from "../repositories/attachments";
import { ConversationsRepo } from "../repositories/conversations";
import { WorkspacesRepo, type InboxContext } from "../repositories/workspaces";
import { ActivityClient } from "../services/activity-client";
import { AttachmentsStore } from "../services/attachments-store";
import { RuntimeConfig } from "../services/runtime-config";
import { parseSchema, type RequestBody } from "./request-parsing";

const agentNameSchema = z.string().regex(/^[\p{L}\p{N} ._-]{1,80}$/u);

const threadQuerySchema = z.object({
  state: z.enum(["open", "closed"]).optional(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const threadDetailQuerySchema = z.object({
  cursor: z.coerce.number().int().nonnegative().default(0),
  limit: z.coerce.number().int().min(1).max(100).default(100),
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

const agentAttachmentIdSchema = z.string().regex(/^att_[a-f0-9]{64}$/);

export interface AgentAuth {
  readonly inbox: InboxContext;
  readonly name: string;
}

export const authenticateAgent = Effect.fn("authenticateAgent")(function* (
  authorization: string | undefined,
) {
  const token = readBearerToken(authorization);
  if (!token || token.length > 1024) {
    return yield* new Unauthorized({ message: "A valid agent bearer token is required" });
  }
  const hash = yield* Effect.promise(() => sha256Hex(token));
  const config = yield* RuntimeConfig;
  let inboxId: string | undefined;
  let matches = 0;
  for (const entry of config.agentTokenEntries()) {
    if (timingSafeEqualHex(hash, entry.tokenHash)) {
      inboxId = entry.inboxId;
      matches += 1;
    }
  }
  if (matches !== 1 || !inboxId) {
    return yield* new Unauthorized({ message: "The agent credential is invalid" });
  }
  const workspaces = yield* WorkspacesRepo;
  const inbox = yield* workspaces.findInboxByPublicId(inboxId as InboxId);
  if (inbox === null) {
    return yield* new Unauthorized({ message: "The agent inbox is unavailable" });
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const agentRepo = yield* AgentRepo;
  const count = yield* agentRepo.incrementRateLimit(hash, Math.floor(nowMs / 60_000));
  if (count === null || count > 120) {
    return yield* new RateLimited({ message: "Agent rate limit exceeded; retry next minute" });
  }
  const name = yield* parseSchema(agentNameSchema, config.agentNameForInbox(inboxId) || inboxId);
  return { inbox, name } satisfies AgentAuth;
});

const fetchThreadActivity = Effect.fn("fetchThreadActivity")(function* (
  inboxId: string,
  posthogDistinctId: string | null | undefined,
) {
  const config = yield* RuntimeConfig;
  const connectionResult = parseActivityConnection(config.posthogActivityInboxes, inboxId);
  if (!connectionResult.ok) {
    if (connectionResult.kind === "unconfigured") {
      return null as unknown;
    }
    return { error: connectionResult.message } as unknown;
  }
  const apiKey = config.posthogApiKeyForInbox(inboxId);
  if (!apiKey || !posthogDistinctId) {
    return { error: "PostHog key or customer distinct ID is missing" } as unknown;
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const activityClient = yield* ActivityClient;
  return yield* activityClient
    .fetchActivity({
      connection: connectionResult.connection,
      apiKey,
      distinctId: posthogDistinctId,
      options: { count: 20, minutes: 10080, activityKind: "all" },
      end: nowMs,
    })
    .pipe(
      Effect.map((result) => result as unknown),
      Effect.catchTag("ActivityError", (error) => Effect.succeed({ error: error.message })),
    );
});

export const listAgentThreads = Effect.fn("listAgentThreads")(function* (
  authorization: string | undefined,
  rawQuery: Record<string, string | undefined>,
) {
  const { inbox } = yield* authenticateAgent(authorization);
  const query = yield* parseSchema(threadQuerySchema, rawQuery);
  const cursor = query.cursor ? decodeAgentThreadCursor(query.cursor) : undefined;
  if (cursor === null) {
    return yield* new InvalidRequest({ message: "Invalid thread cursor" });
  }
  const conversations = yield* ConversationsRepo;
  const page = yield* conversations.listAgentThreads({
    workspaceId: inbox.workspaceId,
    inboxId: inbox.inboxId,
    ...(query.state === undefined ? {} : { state: query.state }),
    ...(cursor === undefined ? {} : { cursor }),
    limit: query.limit,
  });
  const last = page.rows.at(-1)?.thread;
  return {
    threads: page.rows.map((row) => ({
      ...row.thread,
      state: row.thread.status,
      lastCustomerAt: row.thread.lastCustomerAt?.toISOString() ?? null,
      lastOperatorAt: row.thread.lastOperatorAt?.toISOString() ?? null,
      lastAgentAt: row.thread.lastAgentAt?.toISOString() ?? null,
      visitor: row.visitor,
      discordThreadUrl: null,
    })),
    nextCursor:
      page.hasMore && last
        ? encodeAgentThreadCursor({ at: last.lastActivityAt.getTime(), id: last.id })
        : null,
  };
});

export const getAgentThread = Effect.fn("getAgentThread")(function* (input: {
  readonly authorization: string | undefined;
  readonly threadId: ThreadId;
  readonly rawQuery: Record<string, string | undefined>;
}) {
  const { inbox } = yield* authenticateAgent(input.authorization);
  const conversations = yield* ConversationsRepo;
  const thread = yield* conversations.findThreadById({
    workspaceId: inbox.workspaceId,
    inboxId: inbox.inboxId,
    threadId: input.threadId,
  });
  if (thread === null) {
    return yield* new NotFound({ message: "Thread not found" });
  }
  const query = yield* parseSchema(threadDetailQuerySchema, input.rawQuery);
  const workspaces = yield* WorkspacesRepo;
  const visitorRow = yield* workspaces.findVisitorWithVerifiedUser(thread.visitorId);
  const visitor = visitorRow?.visitor;
  const page = yield* conversations.listAgentThreadMessages({
    workspaceId: inbox.workspaceId,
    inboxId: inbox.inboxId,
    threadId: thread.id,
    cursor: query.cursor,
    limit: query.limit,
  });
  const lastRowId = page.rows.at(-1)?.rowId;
  const activity = yield* fetchThreadActivity(inbox.inboxId, visitor?.posthogDistinctId);
  return {
    thread: { ...thread, state: thread.status },
    visitor,
    verifiedUserId: visitorRow?.verifiedUserId ?? null,
    discordThreadUrl: null,
    messages: page.rows.map((message) => ({
      ...message,
      attachments: (message.attachments ?? []).map((attachment) => ({
        ...attachment,
        agentDownloadPath: `/v1/agent/threads/${encodeURIComponent(thread.id)}/attachments/${encodeURIComponent(attachment.id)}`,
      })),
      translations: [],
      onDemandTranslations: [],
    })),
    through: String(lastRowId ?? query.cursor),
    nextCursor: page.hasMore && lastRowId !== undefined ? String(lastRowId) : null,
    activity,
  };
});

export const postAgentReply = Effect.fn("postAgentReply")(function* (input: {
  readonly authorization: string | undefined;
  readonly threadId: ThreadId;
  readonly body: RequestBody;
}) {
  const auth = yield* authenticateAgent(input.authorization);
  const conversations = yield* ConversationsRepo;
  const thread = yield* conversations.findThreadById({
    workspaceId: auth.inbox.workspaceId,
    inboxId: auth.inbox.inboxId,
    threadId: input.threadId,
  });
  if (thread === null) {
    return yield* new NotFound({ message: "Thread not found" });
  }
  const request = yield* parseSchema(replySchema, yield* input.body);
  if (request.translate !== "off") {
    return yield* new InvalidRequest({
      message:
        "Backend translation has been removed; post translated text directly with translate omitted or 'off'",
    });
  }

  const payload = { threadId: input.threadId, text: request.text, translate: "off" };
  const agentRepo = yield* AgentRepo;
  const stored = yield* agentRepo.findAgentReply(auth.inbox.inboxId, request.idempotencyKey);
  if (stored !== null && !sameAgentReplyRequest(stored.request_json, payload)) {
    return yield* new Conflict({ message: "Idempotency key belongs to another immutable reply" });
  }
  const messageId =
    stored?.message_id ??
    (yield* Effect.promise(() =>
      deriveAgentReplyMessageId({
        inboxId: auth.inbox.inboxId,
        idempotencyKey: request.idempotencyKey,
      }),
    ));
  const workspaces = yield* WorkspacesRepo;
  const { created } = yield* agentRepo.publishAgentReply({
    messageId,
    workspaceId: auth.inbox.workspaceId,
    inboxId: auth.inbox.inboxId,
    threadId: input.threadId,
    idempotencyKey: request.idempotencyKey,
    canonicalRequest: JSON.stringify(payload),
    authorName: auth.name,
    text: request.text,
    nowMs: yield* Clock.currentTimeMillis,
    email: yield* workspaces.findInboxEmailConfig(auth.inbox.inboxId),
  });

  const message = yield* conversations.findMessageById(messageId);
  if (
    message !== null &&
    (message.threadId !== thread.id || message.originalText !== request.text)
  ) {
    return yield* new Conflict({ message: "Idempotency key belongs to another immutable reply" });
  }
  if (message?.customerAvailability !== "available") {
    return yield* new Conflict({ message: "Thread is closed" });
  }
  return {
    messageId,
    status: "available" as const,
    acceptance: created ? ("created" as const) : ("existing" as const),
    workflowStatus: null,
    processingStatus: message.processingStatus,
    failureCode: message.failureCode,
  };
});

export const downloadAgentAttachment = Effect.fn("downloadAgentAttachment")(function* (input: {
  readonly authorization: string | undefined;
  readonly threadId: ThreadId;
  readonly rawAttachmentId: string;
}) {
  const { inbox } = yield* authenticateAgent(input.authorization);
  const attachmentId = yield* parseSchema(agentAttachmentIdSchema, input.rawAttachmentId);
  const attachmentsRepo = yield* AttachmentsRepo;
  const row = yield* attachmentsRepo.findAgentThreadAttachment({
    attachmentId,
    inboxId: inbox.inboxId,
    workspaceId: inbox.workspaceId,
    threadId: input.threadId,
  });
  if (row === null) {
    return yield* new NotFound({ message: "Attachment not found in this thread" });
  }
  const store = yield* AttachmentsStore;
  const object = yield* store.getStream(row.object_key);
  if (object === null) {
    return yield* new NotFound({ message: "Attachment content is missing" });
  }
  return {
    body: object.body,
    headers: buildAgentAttachmentHeaders(object.size, row.name, row.content_type),
  };
});
