import type {
  InboxId,
  MessageId,
  ThreadId,
  WorkflowInstanceId,
  WorkspaceId,
} from "@respondkit/protocol";
import { DatabaseSync } from "node:sqlite";
import { d1Codecs, type DrizzleD1Database } from "drizzle-orm/d1";
import {
  drizzle,
  type SqliteProxyBatchItem,
  type SqliteProxyExecutors,
} from "drizzle-orm/sqlite-proxy";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  acceptReplyIngress,
  findInFlightDiscordReplies,
  type DiscordReplyIngressInput,
} from "./repository";

const workspaceId = "workspace_1" as WorkspaceId;
const inboxId = "inbox_1" as InboxId;
const threadId = "thread_1" as ThreadId;

const openDatabases: DatabaseSync[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    database.close();
  }
});

function createTestDatabase(): DrizzleD1Database {
  const database = new DatabaseSync(":memory:");
  openDatabases.push(database);
  database.exec(`
    create table thread (
      id text primary key not null,
      workspace_id text not null,
      inbox_id text not null,
      last_activity_at integer not null,
      updated_at integer not null
    );
    create table message (
      row_id integer primary key autoincrement not null,
      id text not null,
      workspace_id text not null,
      inbox_id text not null,
      thread_id text not null,
      client_message_id text,
      workflow_instance_id text not null,
      direction text not null,
      original_text text not null,
      author_kind text,
      author_name text,
      attachments text not null default '[]',
      original_language text,
      reply_translation text,
      reply_translation_request text,
      customer_visible_text text,
      customer_visible_language text,
      operator_visible_text text,
      accepted_at integer not null,
      processing_generation integer default 1 not null,
      processing_status text default 'processing' not null,
      customer_availability text default 'pending' not null,
      operator_projection_status text default 'not_applicable' not null,
      discord_audit_status text default 'not_applicable' not null,
      failure_stage text,
      failure_code text,
      created_at integer not null,
      updated_at integer not null
    );
    create unique index message_id_uq on message (id);
    create unique index message_workflow_instance_uq on message (workflow_instance_id);
    create unique index message_thread_client_id_uq
      on message (workspace_id, thread_id, client_message_id);
    create table discord_interaction (
      integration_id text not null,
      interaction_id text not null,
      workspace_id text not null,
      inbox_id text not null,
      thread_id text not null,
      message_id text not null,
      application_id text not null,
      guild_id text not null,
      discord_thread_id text not null,
      operator_user_id text not null,
      operator_role_ids text default '[]' not null,
      command_name text not null,
      normalized_message text not null,
      accepted_at integer not null,
      created_at integer not null,
      primary key (integration_id, interaction_id)
    );
    create unique index discord_interaction_message_uq on discord_interaction (message_id);
    insert into thread (id, workspace_id, inbox_id, last_activity_at, updated_at)
      values ('thread_1', 'workspace_1', 'inbox_1', 0, 0);
  `);

  const prepare = (sql: string, rowMode?: "array" | "object") => {
    const statement = database.prepare(sql);
    statement.setReturnArrays(rowMode !== "object");
    return statement;
  };

  const toParams = (params: unknown[]) =>
    params as (null | number | bigint | string | Uint8Array)[];

  const execute = (query: SqliteProxyBatchItem) => {
    if (query.method === "run") {
      return database.prepare(query.sql).run(...toParams(query.params));
    }
    const statement = prepare(query.sql, query.rowMode);
    if (query.method === "get") {
      return statement.get(...toParams(query.params));
    }
    return statement.all(...toParams(query.params));
  };

  const executors: SqliteProxyExecutors = {
    get: async (sql, params, rowMode) => prepare(sql, rowMode).get(...toParams(params)) as never,
    all: async (sql, params, rowMode) => prepare(sql, rowMode).all(...toParams(params)) as never,
    run: async (sql, params) => database.prepare(sql).run(...toParams(params)),
    batch: async (batch) => {
      database.exec("begin");
      try {
        const results = batch.map(execute);
        database.exec("commit");
        return results;
      } catch (error) {
        database.exec("rollback");
        throw error;
      }
    },
  };

  return drizzle(executors, { codecs: d1Codecs }) as unknown as DrizzleD1Database;
}

function replyInput(acceptedAt: Date): DiscordReplyIngressInput {
  return {
    integrationId: "integration_1",
    interactionId: "interaction_reply_1",
    workspaceId,
    inboxId,
    threadId,
    messageId: "message_1" as MessageId,
    workflowInstanceId: "workflow_1" as WorkflowInstanceId,
    applicationId: "application_1",
    guildId: "guild_1",
    discordThreadId: "discord_thread_1",
    operatorUserId: "operator_1",
    operatorRoleIds: ["role_2", "role_1"],
    acceptedAt,
    originalEnglishText: "How can I help?",
  };
}

describe("Discord interaction timestamp replay", () => {
  it("accepts a replayed reply with a later observation time and returns canonical timestamps", async () => {
    const db = createTestDatabase();
    const firstAcceptedAt = new Date(1_000);
    const initial = await acceptReplyIngress(db, replyInput(firstAcceptedAt));
    expect(initial.kind).toBe("inserted");

    const replay = await acceptReplyIngress(db, replyInput(new Date(99_000)));
    expect(replay).toMatchObject({
      kind: "existing",
      immutablePayloadMatches: true,
    });
    expect(replay.interaction.acceptedAt).toEqual(firstAcceptedAt);
    expect(replay.message.acceptedAt).toEqual(firstAcceptedAt);

    const changedPayload = await acceptReplyIngress(db, {
      ...replyInput(new Date(100_000)),
      originalEnglishText: "This changed",
    });
    expect(changedPayload.immutablePayloadMatches).toBe(false);
    expect(changedPayload.interaction.acceptedAt).toEqual(firstAcceptedAt);
  });

  it("finds unfinished replies with matching text and excludes succeeded or failed rows", async () => {
    const db = createTestDatabase();
    const raw = openDatabases.at(-1)!;
    await acceptReplyIngress(db, {
      ...replyInput(new Date(1_000)),
      interactionId: "interaction_processing",
      messageId: "message_processing" as MessageId,
      workflowInstanceId: "workflow_processing" as WorkflowInstanceId,
      originalEnglishText: "Same text",
    });
    await acceptReplyIngress(db, {
      ...replyInput(new Date(1_500)),
      interactionId: "interaction_audit_pending",
      messageId: "message_audit_pending" as MessageId,
      workflowInstanceId: "workflow_audit_pending" as WorkflowInstanceId,
      originalEnglishText: "Same text",
    });
    raw.exec(
      "update message set processing_status = 'processing', customer_availability = 'available' where id = 'message_audit_pending'",
    );
    await acceptReplyIngress(db, {
      ...replyInput(new Date(2_000)),
      interactionId: "interaction_delivered",
      messageId: "message_delivered" as MessageId,
      workflowInstanceId: "workflow_delivered" as WorkflowInstanceId,
      originalEnglishText: "Same text",
    });
    raw.exec(
      "update message set processing_status = 'succeeded', customer_availability = 'available' where id = 'message_delivered'",
    );
    await acceptReplyIngress(db, {
      ...replyInput(new Date(3_000)),
      interactionId: "interaction_failed",
      messageId: "message_failed" as MessageId,
      workflowInstanceId: "workflow_failed" as WorkflowInstanceId,
      originalEnglishText: "Same text",
    });
    raw.exec(
      "update message set processing_status = 'failed', customer_availability = 'not_available' where id = 'message_failed'",
    );
    raw.exec(`
      insert into discord_interaction (
        integration_id, interaction_id, workspace_id, inbox_id, thread_id, message_id,
        application_id, guild_id, discord_thread_id, operator_user_id, operator_role_ids,
        command_name, normalized_message, accepted_at, created_at
      ) values (
        'integration_1', 'interaction_orphan', 'workspace_1', 'inbox_1', 'thread_1', 'message_orphan',
        'application_1', 'guild_1', 'discord_thread_1', 'operator_1', '["role_1"]',
        'reply', 'Same text', 4000, 4000
      )
    `);

    const matches = await findInFlightDiscordReplies(db, {
      workspaceId,
      inboxId,
      threadId,
      normalizedMessage: "Same text",
    });
    expect(
      matches.map((entry) => ({
        interactionId: entry.interaction.interactionId,
        hasMessage: entry.message !== null,
        customerAvailability: entry.message?.customerAvailability ?? null,
      })),
    ).toEqual([
      { interactionId: "interaction_orphan", hasMessage: false, customerAvailability: null },
      {
        interactionId: "interaction_audit_pending",
        hasMessage: true,
        customerAvailability: "available",
      },
      {
        interactionId: "interaction_processing",
        hasMessage: true,
        customerAvailability: "pending",
      },
    ]);
  });
});
