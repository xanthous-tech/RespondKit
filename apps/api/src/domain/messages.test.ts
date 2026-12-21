import type { Cursor } from "@respondkit/protocol";
import { describe, expect, it } from "vite-plus/test";

import {
  calculateAttachmentPartSize,
  expectedAttachmentPartLength,
  hasAllAttachmentParts,
  sanitizeAttachmentFilename,
} from "./attachments";
import { publicEmailUrl } from "./email";
import {
  decodeAgentThreadCursor,
  encodeAgentThreadCursor,
  parseTranscriptCursor,
  sameAgentReplyRequest,
  sortMessagesForDisplay,
  toCustomerMessageState,
} from "./messages";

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
      { rowId: 3, id: "message_a", acceptedAt: 2_000 },
    ];

    expect(sortMessagesForDisplay(rows).map(({ id }) => id)).toEqual([
      "message_c",
      "message_a",
      "message_b",
    ]);
  });
});

describe("cursor and payload helpers", () => {
  it("validates transcript and agent cursors and immutable reply equality", () => {
    expect(parseTranscriptCursor("0" as Cursor)).toBe(0);
    expect(parseTranscriptCursor("42" as Cursor)).toBe(42);
    expect(parseTranscriptCursor("-1" as Cursor)).toBeNull();
    expect(parseTranscriptCursor("99999999999999999999" as Cursor)).toBeNull();

    const encoded = encodeAgentThreadCursor({ at: 1000, id: "thread_1" });
    expect(decodeAgentThreadCursor(encoded)).toEqual({ at: 1000, id: "thread_1" });
    expect(decodeAgentThreadCursor("not-base64")).toBeNull();

    expect(
      sameAgentReplyRequest(JSON.stringify({ threadId: "t1", text: "Hi", translate: "off" }), {
        threadId: "t1",
        text: "Hi",
        translate: "off",
      }),
    ).toBe(true);
    expect(sameAgentReplyRequest("{", { threadId: "t1", text: "Hi", translate: "off" })).toBe(
      false,
    );
  });

  it("computes multipart part sizing, expected lengths, filename sanitization, and public email URLs", () => {
    expect(calculateAttachmentPartSize(10)).toBe(8 * 1024 * 1024);
    expect(calculateAttachmentPartSize(200_000 * 1024 * 1024)).toBeGreaterThan(8 * 1024 * 1024);
    expect(expectedAttachmentPartLength(10, 8, 1)).toBe(8);
    expect(expectedAttachmentPartLength(10, 8, 2)).toBe(2);
    expect(hasAllAttachmentParts([{ partNumber: 1 }, { partNumber: 2 }], 10, 8)).toBe(true);
    expect(hasAllAttachmentParts([{ partNumber: 1 }, { partNumber: 3 }], 10, 8)).toBe(false);
    expect(sanitizeAttachmentFilename(undefined, 0)).toBe("attachment-1");
    expect(sanitizeAttachmentFilename("a\r\nb", 0)).toBe("a__b");
    expect(publicEmailUrl("https://api.example.test", "/v1/files/abc")).toBe(
      "https://api.example.test/v1/files/abc",
    );
    expect(publicEmailUrl("http://localhost:8787", "/v1/files/abc")).toBe(
      "http://localhost:8787/v1/files/abc",
    );
    expect(() => publicEmailUrl(undefined, "/")).toThrow();
    expect(() => publicEmailUrl("http://insecure.example.com", "/")).toThrow();
  });
});
