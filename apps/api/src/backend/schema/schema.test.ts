import { getTableConfig } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vite-plus/test";

import { customerTranscriptEntries, messageTranslations, messages, threads } from "./conversations";
import { allowedOrigins, inboxes, products, visitors, workspaces } from "./workspaces";

describe("workspace D1 schema", () => {
  it("owns the complete non-secret customer topology", () => {
    expect(
      [workspaces, products, inboxes, allowedOrigins, visitors].map(
        (table) => getTableConfig(table).name,
      ),
    ).toEqual(["workspace", "product", "inbox", "allowed_origin", "visitor"]);
  });

  it("uses scoped foreign keys for every workspace-owned child", () => {
    expect(getTableConfig(products).foreignKeys).toHaveLength(1);
    expect(getTableConfig(inboxes).foreignKeys).toHaveLength(1);
    expect(getTableConfig(allowedOrigins).foreignKeys).toHaveLength(1);
    expect(getTableConfig(visitors).foreignKeys).toHaveLength(1);
  });

  it("does not store runtime provider secrets", () => {
    const columns = [workspaces, products, inboxes, allowedOrigins, visitors]
      .flatMap((table) => getTableConfig(table).columns)
      .map((column) => column.name);

    expect(columns).not.toContain("discord_bot_token");
    expect(columns).not.toContain("gemini_api_key");
    expect(columns).not.toContain("widget_signing_key");
  });

  it("stores the browser profile installation on the visitor, not the inbox", () => {
    const inboxColumns = getTableConfig(inboxes).columns.map((column) => column.name);
    const visitorColumns = getTableConfig(visitors).columns.map((column) => column.name);

    expect(inboxColumns).not.toContain("installation_id");
    expect(visitorColumns).toContain("installation_id");
  });

  it("keeps client-reported user IDs advisory instead of unique identity keys", () => {
    const externalUserIndex = getTableConfig(visitors).indexes.find(
      (index) => index.config.name === "visitor_external_user_inbox_idx",
    );

    expect(externalUserIndex?.config.unique).toBe(false);
  });
});

describe("conversation D1 schema", () => {
  it("uses the durable model names consumed by the migration ledger", () => {
    expect(
      [threads, messages, customerTranscriptEntries, messageTranslations].map(
        (table) => getTableConfig(table).name,
      ),
    ).toEqual(["thread", "message", "customer_transcript_entry", "message_translation"]);
  });

  it("uses append-only state revisions as the autoincrement polling cursor", () => {
    const config = getTableConfig(customerTranscriptEntries);
    const rowId = config.columns.find((column) => column.name === "row_id");

    expect(rowId).toMatchObject({
      primary: true,
      autoIncrement: true,
    });
    expect(config.columns.map((column) => column.name)).toEqual([
      "row_id",
      "workspace_id",
      "inbox_id",
      "thread_id",
      "message_id",
      "processing_generation",
      "event_kind",
      "event_at",
    ]);
    expect(config.indexes.map((index) => index.config.name)).toContain(
      "customer_transcript_entry_revision_uq",
    );
  });

  it("enforces workspace-scoped parent relationships", () => {
    expect(getTableConfig(threads).foreignKeys).toHaveLength(2);
    expect(getTableConfig(messages).foreignKeys).toHaveLength(1);
    expect(getTableConfig(customerTranscriptEntries).foreignKeys).toHaveLength(1);
    expect(getTableConfig(messageTranslations).foreignKeys).toHaveLength(1);
  });
});
