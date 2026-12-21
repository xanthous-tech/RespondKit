import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { Context, Effect, Layer } from "effect";

import { StorageError } from "../errors";

export type Sql = Pick<
  DrizzleD1Database,
  "batch" | "select" | "insert" | "update" | "delete" | "get" | "all" | "run"
>;

export type DrizzleBatchStatements = readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

export interface RawStatement {
  readonly sql: string;
  readonly params?: readonly unknown[];
}

function bindStatement(binding: D1Database, statement: RawStatement): D1PreparedStatement {
  const prepared = binding.prepare(statement.sql);
  if (statement.params === undefined || statement.params.length === 0) {
    return prepared;
  }
  return prepared.bind(...statement.params);
}

export class Db extends Context.Service<
  Db,
  {
    readonly query: <A>(
      operation: string,
      execute: (sql: Sql) => PromiseLike<A>,
    ) => Effect.Effect<A, StorageError>;
    readonly batch: <T extends DrizzleBatchStatements>(
      operation: string,
      statements: (sql: Sql) => T,
    ) => Effect.Effect<BatchResponse<T>, StorageError>;
    readonly rawFirst: <T>(
      operation: string,
      statement: RawStatement,
    ) => Effect.Effect<T | null, StorageError>;
    readonly rawAll: <T>(
      operation: string,
      statement: RawStatement,
    ) => Effect.Effect<readonly T[], StorageError>;
    readonly rawRun: (
      operation: string,
      statement: RawStatement,
    ) => Effect.Effect<void, StorageError>;
    readonly rawBatch: <T = Record<string, unknown>>(
      operation: string,
      statements: readonly RawStatement[],
    ) => Effect.Effect<readonly D1Result<T>[], StorageError>;
  }
>()("respondkit/Db") {
  static layer(binding: D1Database) {
    const client = drizzle(binding);
    const query = <A>(operation: string, execute: (sql: Sql) => PromiseLike<A>) =>
      Effect.tryPromise({
        try: () => execute(client),
        catch: (cause) => new StorageError({ operation, cause }),
      });

    const batch = <T extends DrizzleBatchStatements>(
      operation: string,
      statements: (sql: Sql) => T,
    ) => query(operation, () => client.batch(statements(client)));

    const rawFirst = <T>(operation: string, statement: RawStatement) =>
      Effect.tryPromise({
        try: () => bindStatement(binding, statement).first<T>(),
        catch: (cause) => new StorageError({ operation, cause }),
      });

    const rawAll = <T>(operation: string, statement: RawStatement) =>
      Effect.tryPromise({
        try: async () => (await bindStatement(binding, statement).all<T>()).results,
        catch: (cause) => new StorageError({ operation, cause }),
      });

    const rawRun = (operation: string, statement: RawStatement) =>
      Effect.tryPromise({
        try: async () => {
          await bindStatement(binding, statement).run();
        },
        catch: (cause) => new StorageError({ operation, cause }),
      });

    const rawBatch = <T = Record<string, unknown>>(
      operation: string,
      statements: readonly RawStatement[],
    ) =>
      Effect.tryPromise({
        try: () =>
          binding.batch<T>(statements.map((statement) => bindStatement(binding, statement))),
        catch: (cause) => new StorageError({ operation, cause }),
      });

    return Layer.succeed(Db, { query, batch, rawFirst, rawAll, rawRun, rawBatch });
  }
}
