import {
  CreateThreadRequestV1Schema,
  ListMessagesQueryV1Schema,
  MarkThreadReadRequestV1Schema,
  SendMessageRequestV1Schema,
  deriveCustomerMessageIdentity,
  type AttachmentV1,
  type MessageAcceptanceV1,
  type ThreadId,
} from "@respondkit/protocol";
import { DateTime, Effect } from "effect";

import { deriveThreadId } from "../../domain/identity";
import { toCustomerMessageV1, toCustomerThreadV1 } from "../../domain/messages";
import { Conflict, Defect, InvalidRequest } from "../errors";
import { ConversationsRepo, type MessageRow } from "../repositories/conversations";
import { claimAttachments } from "./attachments";
import {
  authenticateCustomer,
  requireOwnedThread,
  type CustomerAuthHeaders,
} from "./customer-auth";
import { parseSchema, type RequestBody } from "./request-parsing";

const buildMessageAcceptance = Effect.fn("buildMessageAcceptance")(function* (message: MessageRow) {
  if (message.clientMessageId === null) {
    return yield* new Defect({ cause: "Customer message identity is missing" });
  }
  const dto = toCustomerMessageV1(message);
  if (dto === null) {
    return yield* new Defect({ cause: "Customer message text is missing" });
  }
  if (message.processingStatus === "failed") {
    return {
      messageId: message.id,
      clientMessageId: message.clientMessageId,
      status: "failed",
      ...(message.failureCode === null ? {} : { failureCode: message.failureCode }),
      message: dto,
    } satisfies MessageAcceptanceV1;
  }
  if (message.processingStatus === "succeeded") {
    return {
      messageId: message.id,
      clientMessageId: message.clientMessageId,
      status: "available",
      message: dto,
    } satisfies MessageAcceptanceV1;
  }
  return {
    messageId: message.id,
    clientMessageId: message.clientMessageId,
    status: "processing",
    message: dto,
  } satisfies MessageAcceptanceV1;
});

export const listThreads = Effect.fn("listThreads")(function* (
  headers: CustomerAuthHeaders,
  after: string | undefined,
) {
  const auth = yield* authenticateCustomer(headers);
  if (after !== undefined && after.length > 256) {
    return yield* new InvalidRequest({ message: "Invalid history cursor" });
  }
  const conversations = yield* ConversationsRepo;
  return yield* conversations.listCustomerThreads({
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    visitorId: auth.visitor.id,
    ...(auth.claims.customerId === undefined ? {} : { customerId: auth.claims.customerId }),
    ...(after === undefined ? {} : { after }),
  });
});

export const listThreadStatuses = Effect.fn("listThreadStatuses")(function* (
  headers: CustomerAuthHeaders,
  after: string | undefined,
) {
  const auth = yield* authenticateCustomer(headers);
  if (after !== undefined && after.length > 256) {
    return yield* new InvalidRequest({ message: "Invalid history cursor" });
  }
  const conversations = yield* ConversationsRepo;
  return yield* conversations.listCustomerThreadStatuses({
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    visitorId: auth.visitor.id,
    ...(auth.claims.customerId === undefined ? {} : { customerId: auth.claims.customerId }),
    ...(after === undefined ? {} : { after }),
  });
});

export const createCustomerThread = Effect.fn("createCustomerThread")(function* (
  headers: CustomerAuthHeaders,
  body: RequestBody,
) {
  const auth = yield* authenticateCustomer(headers);
  const request = yield* parseSchema(CreateThreadRequestV1Schema, yield* body);
  const createdAt = yield* DateTime.nowAsDate;
  const id = yield* Effect.promise(() =>
    deriveThreadId({
      workspaceId: auth.claims.workspaceId,
      inboxId: auth.claims.inboxId,
      visitorId: auth.claims.visitorId,
      clientThreadId: request.clientThreadId,
    }),
  );
  const conversations = yield* ConversationsRepo;
  const thread = yield* conversations.createThread({
    id,
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    visitorId: auth.claims.visitorId,
    clientThreadId: request.clientThreadId,
    createdAt,
  });
  return { thread: toCustomerThreadV1(thread) };
});

export const getCustomerThread = Effect.fn("getCustomerThread")(function* (
  headers: CustomerAuthHeaders,
  threadId: ThreadId,
) {
  const auth = yield* authenticateCustomer(headers);
  const thread = yield* requireOwnedThread(auth, threadId);
  return { thread: toCustomerThreadV1(thread) };
});

export const markThreadRead = Effect.fn("markThreadRead")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly threadId: ThreadId;
  readonly body: RequestBody;
}) {
  const auth = yield* authenticateCustomer(input.headers);
  const thread = yield* requireOwnedThread(auth, input.threadId);
  const { cursor } = yield* parseSchema(MarkThreadReadRequestV1Schema, yield* input.body);
  const conversations = yield* ConversationsRepo;
  const accepted = yield* conversations.acknowledgeCustomerRead({
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    threadId: thread.id,
    cursor,
  });
  if (!accepted) {
    return yield* new InvalidRequest({
      message: "Read cursor does not belong to this conversation",
    });
  }
  return { ok: true as const };
});

export const listThreadMessages = Effect.fn("listThreadMessages")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly threadId: ThreadId;
  readonly after: string | undefined;
  readonly rawLimit: string | undefined;
}) {
  const auth = yield* authenticateCustomer(input.headers);
  const thread = yield* requireOwnedThread(auth, input.threadId);
  const limit = input.rawLimit === undefined ? undefined : Number(input.rawLimit);
  const query = yield* parseSchema(ListMessagesQueryV1Schema, {
    ...(input.after === undefined ? {} : { after: input.after }),
    ...(limit === undefined ? {} : { limit }),
  });
  const conversations = yield* ConversationsRepo;
  return yield* conversations.listCustomerMessages({
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    threadId: thread.id,
    ...(query.after === undefined ? {} : { after: query.after }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
  });
});

export const sendThreadMessage = Effect.fn("sendThreadMessage")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly threadId: ThreadId;
  readonly body: RequestBody;
}) {
  const auth = yield* authenticateCustomer(input.headers);
  const thread = yield* requireOwnedThread(auth, input.threadId);
  if (thread.status !== "open") {
    return yield* new Conflict({ message: "The support thread is closed" });
  }
  const request = yield* parseSchema(SendMessageRequestV1Schema, yield* input.body);
  const attachmentIds = request.attachmentIds ?? [];
  const identity = yield* Effect.promise(() =>
    deriveCustomerMessageIdentity({
      workspaceId: auth.claims.workspaceId,
      threadId: thread.id,
      clientMessageId: request.clientMessageId,
    }),
  );
  const conversations = yield* ConversationsRepo;
  const now = yield* DateTime.nowAsDate;

  let attachments: AttachmentV1[] = [];
  if (attachmentIds.length > 0) {
    const existing = yield* conversations.findCustomerMessageByClientId({
      workspaceId: auth.claims.workspaceId,
      inboxId: auth.claims.inboxId,
      threadId: thread.id,
      clientMessageId: request.clientMessageId,
    });
    if (existing !== null) {
      if (
        existing.originalText !== request.text ||
        JSON.stringify(existing.attachments.map((item) => item.id)) !==
          JSON.stringify(attachmentIds)
      ) {
        return yield* new Conflict({
          message: "The client message ID already belongs to another immutable payload",
        });
      }
      const recovered = yield* conversations.recoverCustomerMessage(existing, now);
      const acceptance = yield* buildMessageAcceptance(recovered);
      return { status: 200 as const, body: { acceptance } };
    }
    attachments = yield* claimAttachments(auth.claims, attachmentIds, identity.messageId);
  }

  const created = yield* conversations.createCustomerMessage({
    id: identity.messageId,
    workflowInstanceId: identity.workflowInstanceId,
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    threadId: thread.id,
    clientMessageId: request.clientMessageId,
    acceptedAt: now,
    originalText: request.text,
    attachments,
  });
  if (!created.immutablePayloadMatches) {
    return yield* new Conflict({
      message: "The client message ID already belongs to another immutable payload",
    });
  }
  const acceptance = yield* buildMessageAcceptance(created.message);
  return {
    status: created.inserted ? (201 as const) : (200 as const),
    body: { acceptance },
  };
});
