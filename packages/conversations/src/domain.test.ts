import { describe, expect, it } from "vite-plus/test";

import { sortMessagesForDisplay, toCustomerMessageState } from "./domain";

describe("toCustomerMessageState", () => {
  it("keeps a published operator reply available even if legacy audit status failed", () => {
    const message = {
      direction: "operator_to_customer",
      customerAvailability: "available",
      processingStatus: "failed",
      discordAuditStatus: "failed",
    } as const;

    expect(toCustomerMessageState(message)).toBe("available");
  });

  it("reports a failed outgoing reply as failed", () => {
    const message = {
      direction: "operator_to_customer",
      customerAvailability: "not_available",
      processingStatus: "failed",
      discordAuditStatus: "not_applicable",
    } as const;

    expect(toCustomerMessageState(message)).toBe("failed");
  });

  it("reports a succeeded customer message as available and a processing one as processing", () => {
    expect(
      toCustomerMessageState({
        direction: "customer_to_operator",
        customerAvailability: "available",
        processingStatus: "succeeded",
        discordAuditStatus: "not_applicable",
      }),
    ).toBe("available");

    expect(
      toCustomerMessageState({
        direction: "customer_to_operator",
        customerAvailability: "available",
        processingStatus: "processing",
        discordAuditStatus: "not_applicable",
      }),
    ).toBe("processing");
  });
});

describe("sortMessagesForDisplay", () => {
  it("orders cursor-fetched rows by accepted time and then stable ID", () => {
    const rows = [
      { rowId: 1, id: "message_b", acceptedAt: new Date(2_000) },
      { rowId: 2, id: "message_c", acceptedAt: new Date(1_000) },
      { rowId: 3, id: "message_a", acceptedAt: new Date(2_000) },
    ];

    expect(sortMessagesForDisplay(rows).map(({ id }) => id)).toEqual([
      "message_c",
      "message_a",
      "message_b",
    ]);
  });
});
