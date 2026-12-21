import type {
  AttachmentV1,
  ClientMessageId,
  ClientThreadId,
  Cursor,
  MessageDirection,
  MessageId,
  MessageState,
  MessageV1,
  ThreadId,
  ThreadState,
  ThreadV1,
} from "@respondkit/protocol";
import { z } from "zod";

export type MessageProcessingStatus = "processing" | "retrying" | "succeeded" | "failed";
export type CustomerAvailabilityStatus = "pending" | "available" | "not_available";
export type DiscordAuditStatus = "pending" | "projected" | "failed" | "not_applicable";

export interface MessageStateFields {
  readonly direction: MessageDirection;
  readonly processingStatus: MessageProcessingStatus;
  readonly customerAvailability: CustomerAvailabilityStatus;
  readonly discordAuditStatus: DiscordAuditStatus;
}

export function toCustomerMessageState(message: MessageStateFields): MessageState {
  if (
    message.direction === "operator_to_customer" &&
    message.customerAvailability === "available"
  ) {
    return "available";
  }

  if (message.processingStatus === "failed") {
    return "failed";
  }

  if (message.processingStatus === "succeeded") {
    return "available";
  }

  return "processing";
}

export interface DisplaySortableMessage {
  readonly id: string;
  readonly acceptedAt: Date | string | number;
}

function timestamp(value: Date | string | number): number {
  if (value instanceof Date) {
    return value.getTime();
  }

  return typeof value === "number" ? value : new Date(value).getTime();
}

export function sortMessagesForDisplay<const TMessage extends DisplaySortableMessage>(
  rows: readonly TMessage[],
): TMessage[] {
  return [...rows].sort((left, right) => {
    const acceptedAtDifference = timestamp(left.acceptedAt) - timestamp(right.acceptedAt);

    return acceptedAtDifference === 0 ? left.id.localeCompare(right.id) : acceptedAtDifference;
  });
}

export function parseTranscriptCursor(cursor: Cursor): number | null {
  const parsed = Number(cursor);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

const agentThreadCursorSchema = z.object({
  at: z.number().int().nonnegative(),
  id: z.string().min(1).max(128),
});

export type AgentThreadCursor = z.infer<typeof agentThreadCursorSchema>;

export function decodeAgentThreadCursor(encoded: string): AgentThreadCursor | null {
  try {
    return agentThreadCursorSchema.parse(JSON.parse(atob(encoded)));
  } catch {
    return null;
  }
}

export function encodeAgentThreadCursor(cursor: AgentThreadCursor): string {
  return btoa(JSON.stringify(cursor));
}

const storedAgentReplyRequestSchema = z.object({
  threadId: z.string(),
  text: z.string(),
  translate: z.string().default("off"),
});

export function sameAgentReplyRequest(
  storedJson: string,
  expected: { readonly threadId: string; readonly text: string; readonly translate: string },
): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(storedJson);
  } catch {
    return false;
  }
  const parsed = storedAgentReplyRequestSchema.safeParse(raw);
  return (
    parsed.success &&
    parsed.data.threadId === expected.threadId &&
    parsed.data.text === expected.text &&
    parsed.data.translate === expected.translate
  );
}

export function buildAgentReplyEnvelopeJson(input: {
  readonly messageId: string;
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly threadId: string;
  readonly nowMs: number;
  readonly text: string;
  readonly authorName: string;
}): string {
  return JSON.stringify({
    messageId: input.messageId,
    workspaceId: input.workspaceId,
    inboxId: input.inboxId,
    threadId: input.threadId,
    acceptedAt: new Date(input.nowMs).toISOString(),
    originalText: input.text,
    authorKind: "agent",
    authorName: input.authorName,
  });
}

export interface ProjectableCustomerMessage extends MessageStateFields {
  readonly id: MessageId;
  readonly threadId: ThreadId;
  readonly clientMessageId: ClientMessageId | null;
  readonly customerVisibleText: string | null;
  readonly attachments: readonly AttachmentV1[];
  readonly customerVisibleLanguage: string | null;
  readonly acceptedAt: Date;
}

export function toCustomerMessageV1(message: ProjectableCustomerMessage): MessageV1 | null {
  if (!message.customerVisibleText) {
    return null;
  }

  return {
    id: message.id,
    threadId: message.threadId,
    ...(message.clientMessageId === null ? {} : { clientMessageId: message.clientMessageId }),
    direction: message.direction,
    text: message.customerVisibleText,
    ...(message.attachments.length > 0 ? { attachments: [...message.attachments] } : {}),
    ...(message.customerVisibleLanguage === null
      ? {}
      : { language: message.customerVisibleLanguage }),
    acceptedAt: message.acceptedAt.toISOString(),
    state: toCustomerMessageState(message),
  };
}

export interface ProjectableCustomerThread {
  readonly id: ThreadId;
  readonly clientThreadId: ClientThreadId;
  readonly status: ThreadState;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function toCustomerThreadV1(thread: ProjectableCustomerThread): ThreadV1 {
  return {
    id: thread.id,
    clientThreadId: thread.clientThreadId,
    state: thread.status,
    createdAt: thread.createdAt.toISOString(),
    updatedAt: thread.updatedAt.toISOString(),
  };
}
