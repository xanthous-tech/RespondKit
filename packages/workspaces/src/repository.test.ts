import type { InboxId, InstallationId, VisitorId, WorkspaceId } from "@respondkit/protocol";
import { DatabaseSync } from "node:sqlite";
import { d1Codecs, type DrizzleD1Database } from "drizzle-orm/d1";
import {
  drizzle,
  type SqliteProxyBatchItem,
  type SqliteProxyExecutors,
} from "drizzle-orm/sqlite-proxy";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  findVisitorCustomer,
  linkVisitorCustomer,
  recordVisitorAliases,
  revokeVisitorSessions,
} from "./customer-identity";
import {
  findCustomerAuthContext,
  findInboxByPublicId,
  isOriginAllowed,
  upsertVisitor,
} from "./repository";

const workspaceId = "workspace_1" as WorkspaceId;
const inboxId = "inbox_1" as InboxId;
const visitorId = "visitor_1" as VisitorId;
const installationId = "install_1" as InstallationId;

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
    create table workspace (
      id text primary key not null,
      slug text not null,
      name text not null,
      status text default 'active' not null,
      created_at integer not null,
      updated_at integer not null
    );
    create table product (
      id text primary key not null,
      workspace_id text not null,
      slug text not null,
      name text not null,
      created_at integer not null,
      updated_at integer not null
    );
    create table inbox (
      id text primary key not null,
      workspace_id text not null,
      product_id text not null,
      name text not null,
      status text default 'active' not null,
      default_locale text,
      email_config text,
      created_at integer not null,
      updated_at integer not null
    );
    create table allowed_origin (
      id text primary key not null,
      workspace_id text not null,
      inbox_id text not null,
      origin text not null,
      created_at integer not null
    );
    create table visitor (
      id text primary key not null,
      workspace_id text not null,
      inbox_id text not null,
      installation_id text not null,
      session_version integer default 0 not null,
      external_user_id text,
      email text,
      posthog_distinct_id text,
      locale text,
      timezone text,
      region text,
      user_agent text,
      device text,
      metadata text default '{}' not null,
      created_at integer not null,
      updated_at integer not null,
      last_seen_at integer not null
    );
    create unique index visitor_installation_inbox_uq
      on visitor (workspace_id, inbox_id, installation_id);
    create table customer (
      id text primary key not null,
      workspace_id text not null,
      inbox_id text not null,
      user_id text not null,
      created_at integer not null
    );
    create table visitor_customer (
      visitor_id text primary key not null,
      customer_id text not null,
      workspace_id text not null,
      inbox_id text not null,
      linked_at integer not null
    );
    create table visitor_alias (
      id text primary key not null,
      visitor_id text not null,
      kind text not null,
      value text not null,
      first_seen_at integer not null,
      last_seen_at integer not null
    );
    create unique index visitor_alias_value_uq on visitor_alias (visitor_id, kind, value);

    insert into workspace (id, slug, name, status, created_at, updated_at)
      values ('workspace_1', 'ws', 'Workspace', 'active', 1000, 1000);
    insert into product (id, workspace_id, slug, name, created_at, updated_at)
      values ('product_1', 'workspace_1', 'prod', 'Product', 1000, 1000);
    insert into inbox (id, workspace_id, product_id, name, status, default_locale, created_at, updated_at)
      values ('inbox_1', 'workspace_1', 'product_1', 'Support', 'active', 'en', 1000, 1000);
    insert into allowed_origin (id, workspace_id, inbox_id, origin, created_at)
      values ('origin_1', 'workspace_1', 'inbox_1', 'https://app.example.com', 1000);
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

describe("workspaces repository and customer identity", () => {
  it("resolves inbox, origin allowlist, visitor upserts, customer links, aliases, and auth context", async () => {
    const db = createTestDatabase();

    const inbox = await findInboxByPublicId(db, inboxId);
    expect(inbox?.workspaceId).toBe(workspaceId);
    expect(await findInboxByPublicId(db, "inbox_missing" as InboxId)).toBeNull();

    expect(
      await isOriginAllowed(db, {
        workspaceId,
        inboxId,
        origin: "https://app.example.com",
      }),
    ).toBe(true);
    expect(
      await isOriginAllowed(db, {
        workspaceId,
        inboxId,
        origin: "not-a-url",
      }),
    ).toBe(false);

    const visitor = await upsertVisitor(db, {
      id: visitorId,
      installationId,
      workspaceId,
      inboxId,
      observedAt: new Date(2_000),
      externalUserId: "user_1",
      email: "user@example.com",
      posthogDistinctId: "ph_1",
      locale: "en",
      timezone: "UTC",
      region: "US",
      userAgent: "Agent/1",
      metadata: { plan: "pro" },
    });
    expect(visitor.id).toBe(visitorId);
    expect(visitor.sessionVersion).toBe(0);

    const linked = await linkVisitorCustomer(db, {
      workspaceId,
      inboxId,
      visitorId,
      userId: "user_1",
    });
    expect(linked?.userId).toBe("user_1");
    expect((await findVisitorCustomer(db, visitorId))?.customerId).toBe(linked?.customerId);

    expect(
      await linkVisitorCustomer(db, {
        workspaceId,
        inboxId,
        visitorId,
        userId: "different_user",
      }),
    ).toBeNull();

    await recordVisitorAliases(db, visitorId, {
      userId: "user_1",
      posthogDistinctId: "ph_1",
      posthogSessionId: "sess_1",
    });

    const auth = await findCustomerAuthContext(db, {
      workspaceId,
      inboxId,
      visitorId,
      origin: "https://app.example.com",
    });
    expect(auth?.originAllowed).toBe(true);
    expect(auth?.visitor?.id).toBe(visitorId);
    expect(auth?.customerId).toBe(linked?.customerId);

    const invalidOriginAuth = await findCustomerAuthContext(db, {
      workspaceId,
      inboxId,
      visitorId,
      origin: "not-a-url",
    });
    expect(invalidOriginAuth?.originAllowed).toBe(false);

    const missingInboxAuth = await findCustomerAuthContext(db, {
      workspaceId,
      inboxId: "inbox_missing" as InboxId,
      visitorId,
      origin: null,
    });
    expect(missingInboxAuth).toBeNull();

    await revokeVisitorSessions(db, visitorId, 0);
    const afterRevoke = await findCustomerAuthContext(db, {
      workspaceId,
      inboxId,
      visitorId,
      origin: "https://app.example.com",
    });
    expect(afterRevoke?.visitor?.sessionVersion).toBe(1);
  });
});
