import {
  ClientMessageIdSchema,
  ClientSessionIdSchema,
  MessageIdSchema,
  ThreadIdSchema,
  VisitorIdSchema,
  type ClientMessageId,
  type ClientThreadId,
  type InboxId,
  type MessageId,
  type ThreadId,
  type VisitorId,
  type WorkspaceId,
} from "@respondkit/protocol";

import { randomHexToken, sha256Base64Url, sha256Hex } from "./crypto";

export async function deriveVisitorId(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly installationId: string;
}): Promise<VisitorId> {
  return VisitorIdSchema.parse(
    `visitor_${await sha256Base64Url("respondkit/visitor/v1", [
      input.workspaceId,
      input.inboxId,
      input.installationId,
    ])}`,
  );
}

export async function deriveThreadId(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly clientThreadId: ClientThreadId;
}): Promise<ThreadId> {
  return ThreadIdSchema.parse(
    `thread_${await sha256Base64Url("respondkit/thread/v1", [
      input.workspaceId,
      input.inboxId,
      input.visitorId,
      input.clientThreadId,
    ])}`,
  );
}

export async function deriveCustomerId(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly userId: string;
}): Promise<string> {
  return `customer_${await sha256Hex(JSON.stringify([input.workspaceId, input.inboxId, input.userId]))}`;
}

export async function deriveAgentReplyMessageId(input: {
  readonly inboxId: InboxId;
  readonly idempotencyKey: string;
}): Promise<MessageId> {
  return MessageIdSchema.parse(
    `msg_agent_${await sha256Hex(JSON.stringify(["reply/v2", input.inboxId, input.idempotencyKey]))}`,
  );
}

export async function deriveAttachmentId(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly clientUploadId: string;
}): Promise<string> {
  return `att_${await sha256Hex(
    JSON.stringify([input.workspaceId, input.inboxId, input.visitorId, input.clientUploadId]),
  )}`;
}

export async function deriveEmailAttachmentId(messageId: string, index: number): Promise<string> {
  return `att_${await sha256Hex(JSON.stringify([messageId, index]))}`;
}

export async function deriveEmailClientMessageId(
  token: string,
  sourceId: string,
): Promise<ClientMessageId> {
  return ClientMessageIdSchema.parse(`email_${await sha256Hex(JSON.stringify([token, sourceId]))}`);
}

export function createClientSessionId() {
  return ClientSessionIdSchema.parse(`session_${randomHexToken(1)}`);
}
