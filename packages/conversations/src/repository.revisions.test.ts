import type {
  ClientMessageId,
  ClientThreadId,
  Cursor,
  InboxId,
  MessageId,
  ThreadId,
  VisitorId,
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
  acknowledgeCustomerRead,
  createCustomerMessage,
  createThread,
  findOwnedThread,
  findThreadById,
  listCustomerMessages,
  listCustomerThreads,
  listCustomerThreadStatuses,
  recoverCustomerMessage,
} from "./repository";

const workspaceId = "workspace_1" as WorkspaceId;
const inboxId = "inbox_1" as InboxId;
const visitorId = "visitor_1" as VisitorId;
const threadId = "thread_1" as ThreadId;

const openDatabases: DatabaseSync[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    database.close();
  }
});

function createTestDatabase(): { db: DrizzleD1Database; sqlite: DatabaseSync } {
  const database = new DatabaseSync(":memory:");
  openDatabases.push(database);
  database.exec(`
    create table visitor_customer (
      visitor_id text primary key not null,
      customer_id text not null,
      workspace_id text not null,
      inbox_id text not null,
      linked_at integer not null
    );
    create table thread (
      id text primary key not null,
      workspace_id text not null,
      inbox_id text not null,
      visitor_id text not null,
      client_thread_id text not null,
      status text default 'open' not null,
      customer_read_cursor integer default 0 not null,
      latest_reply_cursor integer default 0 not null,
      customer_language text,
      customer_language_updated_at integer,
      created_at integer not null,
      updated_at integer not null,
      last_activity_at integer not null,
      last_customer_at integer,
      last_operator_at integer,
      last_agent_at integer,
      closed_at integer
    );
    create unique index thread_client_id_visitor_uq
      on thread (workspace_id, inbox_id, visitor_id, client_thread_id);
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
    create table customer_transcript_entry (
      row_id integer primary key autoincrement not null,
      workspace_id text not null,
      inbox_id text not null,
      thread_id text not null,
      message_id text not null,
      processing_generation integer not null,
      event_kind text not null,
      event_at integer not null
    );
    create unique index customer_transcript_entry_revision_uq
      on customer_transcript_entry (message_id, processing_generation, event_kind);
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

  return {
    db: drizzle(executors, { codecs: d1Codecs }) as unknown as DrizzleD1Database,
    sqlite: database,
  };
}

describe("conversations repository", () => {
  it("writes customer messages immediately available, updates thread timestamps, and deduplicates replays", async () => {
    const { db } = createTestDatabase();
    await createThread(db, {
      id: threadId,
      workspaceId,
      inboxId,
      visitorId,
      clientThreadId: "client_thread_1" as ClientThreadId,
      createdAt: new Date(500),
    });

    const input = {
      id: "message_1" as MessageId,
      workspaceId,
      inboxId,
      threadId,
      clientMessageId: "client_message_1" as ClientMessageId,
      acceptedAt: new Date(1_000),
      originalText: "Customer message 1",
      localeHint: "th",
    };

    const created = await createCustomerMessage(db, input);
    expect(created.inserted).toBe(true);
    expect(created.immutablePayloadMatches).toBe(true);
    expect(created.message).toMatchObject({
      id: input.id,
      workflowInstanceId: input.id,
      processingStatus: "succeeded",
      customerAvailability: "available",
      operatorProjectionStatus: "not_applicable",
      discordAuditStatus: "not_applicable",
      customerVisibleText: "Customer message 1",
      operatorVisibleText: "Customer message 1",
    });

    const threadAfter = await findThreadById(db, { workspaceId, inboxId, threadId });
    expect(threadAfter?.lastCustomerAt).toEqual(new Date(1_000));
    expect(threadAfter?.lastActivityAt).toEqual(new Date(1_000));

    const firstPage = await listCustomerMessages(db, { workspaceId, inboxId, threadId });
    expect(firstPage.messages).toEqual([
      expect.objectContaining({ id: input.id, state: "available", text: "Customer message 1" }),
    ]);

    const replay = await createCustomerMessage(db, {
      ...input,
      acceptedAt: new Date(99_000),
    });
    expect(replay.inserted).toBe(false);
    expect(replay.immutablePayloadMatches).toBe(true);
    expect(replay.message.acceptedAt).toEqual(input.acceptedAt);

    const conflict = await createCustomerMessage(db, {
      ...input,
      originalText: "Mutated text",
    });
    expect(conflict.inserted).toBe(false);
    expect(conflict.immutablePayloadMatches).toBe(false);

    const afterFirst = await listCustomerMessages(db, {
      workspaceId,
      inboxId,
      threadId,
      after: firstPage.nextCursor,
    });
    expect(afterFirst.messages).toEqual([]);
  });

  it("reads latest_reply_cursor from thread and validates read acknowledgements and ownership", async () => {
    const { db, sqlite } = createTestDatabase();
    await createThread(db, {
      id: threadId,
      workspaceId,
      inboxId,
      visitorId,
      clientThreadId: "client_thread_1" as ClientThreadId,
      createdAt: new Date(500),
    });
    const created = await createCustomerMessage(db, {
      id: "message_2" as MessageId,
      workspaceId,
      inboxId,
      threadId,
      clientMessageId: "client_message_2" as ClientMessageId,
      acceptedAt: new Date(1_000),
      originalText: "Hello",
    });
    expect(created.inserted).toBe(true);
    sqlite.prepare("update thread set latest_reply_cursor = 7 where id = ?").run(threadId);
    sqlite
      .prepare(
        "insert into visitor_customer (visitor_id, customer_id, workspace_id, inbox_id, linked_at) values (?, ?, ?, ?, ?)",
      )
      .run(visitorId, "customer_1", workspaceId, inboxId, 500);

    const statuses = await listCustomerThreadStatuses(db, {
      workspaceId,
      inboxId,
      visitorId,
      customerId: "customer_1",
    });
    expect(statuses.threads).toHaveLength(1);
    expect(statuses.threads[0]?.latestReplyCursor).toBe("7");

    const listed = await listCustomerThreads(db, { workspaceId, inboxId, visitorId });
    expect(listed.threads.map((item) => item.id)).toEqual([threadId]);

    expect(
      await findOwnedThread(db, {
        workspaceId,
        inboxId,
        threadId,
        visitorId: "other_visitor" as VisitorId,
        customerId: "customer_1",
      }),
    ).not.toBeNull();
    expect(
      await findOwnedThread(db, {
        workspaceId,
        inboxId,
        threadId,
        visitorId: "other_visitor" as VisitorId,
      }),
    ).toBeNull();

    const page = await listCustomerMessages(db, { workspaceId, inboxId, threadId });
    expect(
      await acknowledgeCustomerRead(db, {
        workspaceId,
        inboxId,
        threadId,
        cursor: "0" as Cursor,
      }),
    ).toBe(true);
    expect(
      await acknowledgeCustomerRead(db, {
        workspaceId,
        inboxId,
        threadId,
        cursor: page.nextCursor,
      }),
    ).toBe(true);
    expect(
      await acknowledgeCustomerRead(db, {
        workspaceId,
        inboxId,
        threadId,
        cursor: "999" as Cursor,
      }),
    ).toBe(false);
  });

  it("recovers legacy failed and processing customer messages on replay and preserves conflict protection", async () => {
    const { db, sqlite } = createTestDatabase();
    await createThread(db, {
      id: threadId,
      workspaceId,
      inboxId,
      visitorId,
      clientThreadId: "client_thread_1" as ClientThreadId,
      createdAt: new Date(500),
    });

    sqlite
      .prepare(
        `insert into message (
          id, workspace_id, inbox_id, thread_id, client_message_id, workflow_instance_id,
          direction, original_text, customer_visible_text, operator_visible_text,
          accepted_at, processing_generation, processing_status, customer_availability,
          failure_stage, failure_code, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, 'customer_to_operator', 'Retry me', 'Retry me', null, 1000, 1, 'failed', 'available', 'discord_projection', 'discord_500', 1000, 1000)`,
      )
      .run("msg_legacy_failed", workspaceId, inboxId, threadId, "cmsg_failed", "wf_failed");
    sqlite
      .prepare(
        `insert into customer_transcript_entry (
          workspace_id, inbox_id, thread_id, message_id, processing_generation, event_kind, event_at
        ) values (?, ?, ?, 'msg_legacy_failed', 1, 'failed', 1000)`,
      )
      .run(workspaceId, inboxId, threadId);

    const beforeRecovery = await listCustomerMessages(db, { workspaceId, inboxId, threadId });
    expect(beforeRecovery.messages).toEqual([
      expect.objectContaining({ id: "msg_legacy_failed", state: "failed" }),
    ]);

    const conflict = await createCustomerMessage(db, {
      id: "msg_legacy_failed" as MessageId,
      workspaceId,
      inboxId,
      threadId,
      clientMessageId: "cmsg_failed" as ClientMessageId,
      acceptedAt: new Date(2_000),
      originalText: "Different payload",
    });
    expect(conflict.inserted).toBe(false);
    expect(conflict.immutablePayloadMatches).toBe(false);
    expect(conflict.message.processingStatus).toBe("failed");

    const recovered = await createCustomerMessage(db, {
      id: "msg_legacy_failed" as MessageId,
      workspaceId,
      inboxId,
      threadId,
      clientMessageId: "cmsg_failed" as ClientMessageId,
      acceptedAt: new Date(2_500),
      originalText: "Retry me",
    });
    expect(recovered.inserted).toBe(false);
    expect(recovered.immutablePayloadMatches).toBe(true);
    expect(recovered.message).toMatchObject({
      id: "msg_legacy_failed",
      processingGeneration: 2,
      processingStatus: "succeeded",
      customerAvailability: "available",
      operatorVisibleText: "Retry me",
      failureStage: null,
      failureCode: null,
    });

    const afterRecovery = await listCustomerMessages(db, {
      workspaceId,
      inboxId,
      threadId,
      after: beforeRecovery.nextCursor,
    });
    expect(afterRecovery.messages).toEqual([
      expect.objectContaining({ id: "msg_legacy_failed", state: "available", text: "Retry me" }),
    ]);

    const threadAfter = await findThreadById(db, { workspaceId, inboxId, threadId });
    expect(threadAfter?.lastCustomerAt).toEqual(new Date(1_000));
    expect(threadAfter?.lastActivityAt).toEqual(new Date(1_000));

    const staleSnapshot = {
      ...recovered.message,
      processingStatus: "failed" as const,
      customerAvailability: "available" as const,
    };
    const concurrentFallback = await recoverCustomerMessage(db, staleSnapshot, new Date(3_000));
    expect(concurrentFallback.processingStatus).toBe("succeeded");
    expect(concurrentFallback.processingGeneration).toBe(2);
  });
});
