import type { MessageState } from "@respondkit/protocol";

import type {
  CustomerAvailabilityStatus,
  DiscordAuditStatus,
  MessageProcessingStatus,
} from "./schema";

export interface MessageStateFields {
  readonly direction: "customer_to_operator" | "operator_to_customer";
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
