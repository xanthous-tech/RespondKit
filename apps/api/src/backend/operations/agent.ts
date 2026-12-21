import type { InboxId, MessageId, ThreadId } from "@respondkit/protocol";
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
import {
  AgentRepo,
  type AgentReplyMessageScope,
  type StoredAgentReplyRow,
} from "../repositories/agent";
import { AttachmentsRepo } from "../repositories/attachments";
import { ConversationsRepo, type ThreadRow } from "../repositories/conversations";
import { WorkspacesRepo, type InboxContext } from "../repositories/workspaces";
import { ActivityClient } from "../services/activity-client";
import { AttachmentsStore } from "../services/attachments-store";
import { RuntimeConfig } from "../services/runtime-config";
import { enqueueReplyEmail } from "./email";
import { parseSchema } from "./request-parsing";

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

const ensureAgentReplyAvailable = Effect.fn("ensureAgentReplyAvailable")(function* (input: {
  readonly thread: ThreadRow;
  readonly messageId: MessageId;
  readonly authorName: string;
  readonly text: string;
}) {
  const conversations = yield* ConversationsRepo;
  const existing = yield* conversations.findMessageById(input.messageId);
  if (existing?.customerAvailability === "available") {
    return existing;
  }
  if (input.thread.status !== "open") {
    return yield* new Conflict({ message: "Thread is closed" });
  }
  const nowMs = yield* Clock.currentTimeMillis;
  const scope: AgentReplyMessageScope = {
    messageId: input.messageId,
    workspaceId: input.thread.workspaceId,
    inboxId: input.thread.inboxId,
    threadId: input.thread.id,
    nowMs,
  };
  const agentRepo = yield* AgentRepo;
  if (existing === null) {
    yield* agentRepo.materializeAgentReplyMessage({
      ...scope,
      authorName: input.authorName,
      text: input.text,
    });
  } else {
    yield* agentRepo.recoverAgentReplyMessage(scope);
  }
  return yield* conversations.findMessageById(input.messageId);
});

const resolveExistingAgentReply = Effect.fn("resolveExistingAgentReply")(function* (input: {
  readonly thread: ThreadRow;
  readonly stored: StoredAgentReplyRow;
  readonly canonicalPayload: {
    readonly threadId: string;
    readonly text: string;
    readonly translate: string;
  };
  readonly authorName: string;
  readonly text: string;
}) {
  if (!sameAgentReplyRequest(input.stored.request_json, input.canonicalPayload)) {
    return yield* new Conflict({
      message: "Idempotency key belongs to another immutable reply",
    });
  }
  const message = yield* ensureAgentReplyAvailable({
    thread: input.thread,
    messageId: input.stored.message_id as MessageId,
    authorName: input.authorName,
    text: input.text,
  });
  if (message?.customerAvailability === "available") {
    yield* enqueueReplyEmail(input.stored.message_id);
  }
  return {
    messageId: input.stored.message_id,
    status: message?.customerAvailability === "available" ? "available" : "accepted",
    acceptance: "existing" as const,
    workflowStatus: null,
    processingStatus: message?.processingStatus ?? null,
    failureCode: message?.failureCode ?? null,
  };
});

export const postAgentReply = Effect.fn("postAgentReply")(function* (input: {
  readonly authorization: string | undefined;
  readonly threadId: ThreadId;
  readonly rawBody: unknown;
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
  const request = yield* parseSchema(replySchema, input.rawBody);
  if (request.translate !== "off") {
    return yield* new InvalidRequest({
      message:
        "Backend translation has been removed; post translated text directly with translate omitted or 'off'",
    });
  }

  const canonicalPayload = {
    threadId: input.threadId,
    text: request.text,
    translate: "off",
  };
  const canonicalRequest = JSON.stringify(canonicalPayload);
  const agentRepo = yield* AgentRepo;
  let stored = yield* agentRepo.findAgentReply(auth.inbox.inboxId, request.idempotencyKey);

  if (stored === null) {
    if (thread.status !== "open") {
      return yield* new Conflict({ message: "Thread is closed" });
    }
    const messageId = yield* Effect.promise(() =>
      deriveAgentReplyMessageId({
        inboxId: auth.inbox.inboxId,
        idempotencyKey: request.idempotencyKey,
      }),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const inserted = yield* agentRepo.persistAgentReplyAtomically({
      messageId,
      workspaceId: auth.inbox.workspaceId,
      inboxId: auth.inbox.inboxId,
      threadId: input.threadId,
      idempotencyKey: request.idempotencyKey,
      canonicalRequest,
      authorName: auth.name,
      text: request.text,
      nowMs,
    });
    if (inserted) {
      yield* enqueueReplyEmail(messageId);
      return {
        messageId,
        status: "available" as const,
        acceptance: "created" as const,
        workflowStatus: null,
        processingStatus: "succeeded" as const,
        failureCode: null,
      };
    }
    stored = yield* agentRepo.findAgentReply(auth.inbox.inboxId, request.idempotencyKey);
    if (stored === null) {
      return yield* new Conflict({ message: "Thread is closed" });
    }
  }

  return yield* resolveExistingAgentReply({
    thread,
    stored,
    canonicalPayload,
    authorName: auth.name,
    text: request.text,
  });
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
