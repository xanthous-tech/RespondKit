import {
  WorkflowInstanceIdSchema,
  type AttachmentV1,
  type ClientMessageId,
  type ClientThreadId,
  type Cursor,
  type InboxId,
  type ListMessagesResponseV1,
  type ListThreadsResponseV1,
  type ListThreadStatusesResponseV1,
  type MessageId,
  type ThreadId,
  type VisitorId,
  type WorkspaceId,
} from "@respondkit/protocol";
import { and, asc, desc, eq, gt, inArray, lt, lte, or, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";

import {
  parseTranscriptCursor,
  sortMessagesForDisplay,
  toCustomerMessageV1,
  toCustomerThreadV1,
  type AgentThreadCursor,
} from "../../domain/messages";
import { Conflict, InvalidRequest, StorageError } from "../errors";
import {
  customerTranscriptEntries,
  messages,
  threads,
  type MessageRow,
  type ThreadRow,
} from "../schema/conversations";
import { visitorCustomers, visitors, type VisitorRow } from "../schema/workspaces";
import { Db } from "../services/db";

export type { MessageRow, ThreadRow };

export interface CreateThreadInput {
  readonly id: ThreadId;
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly clientThreadId: ClientThreadId;
  readonly createdAt: Date;
  readonly customerLanguage?: string | null;
}

export interface CreateCustomerMessageInput {
  readonly id: MessageId;
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly threadId: ThreadId;
  readonly clientMessageId: ClientMessageId;
  readonly acceptedAt: Date;
  readonly originalText: string;
  readonly attachments?: readonly AttachmentV1[];
  readonly localeHint?: string | null;
}

export interface CustomerMessageCreationResult {
  readonly inserted: boolean;
  readonly immutablePayloadMatches: boolean;
  readonly message: MessageRow;
}

export interface ListCustomerThreadsInput {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly customerId?: string;
  readonly after?: string;
}

function threadScope(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly threadId: ThreadId;
}) {
  return and(
    eq(threads.workspaceId, input.workspaceId),
    eq(threads.inboxId, input.inboxId),
    eq(threads.id, input.threadId),
  );
}

function messageScope(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
}) {
  return and(
    eq(messages.id, input.messageId),
    eq(messages.workspaceId, input.workspaceId),
    eq(messages.inboxId, input.inboxId),
    eq(messages.threadId, input.threadId),
  );
}

export class ConversationsRepo extends Context.Service<
  ConversationsRepo,
  {
    readonly createThread: (
      input: CreateThreadInput,
    ) => Effect.Effect<ThreadRow, StorageError | Conflict>;
    readonly findThreadById: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly threadId: ThreadId;
    }) => Effect.Effect<ThreadRow | null, StorageError>;
    readonly findOwnedThread: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly threadId: ThreadId;
      readonly visitorId: VisitorId;
      readonly customerId?: string;
    }) => Effect.Effect<ThreadRow | null, StorageError>;
    readonly createCustomerMessage: (
      input: CreateCustomerMessageInput,
    ) => Effect.Effect<CustomerMessageCreationResult, StorageError | Conflict>;
    readonly recoverCustomerMessage: (
      message: MessageRow,
      recoveredAt: Date,
    ) => Effect.Effect<MessageRow, StorageError>;
    readonly findCustomerMessageByClientId: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly threadId: ThreadId;
      readonly clientMessageId: ClientMessageId;
    }) => Effect.Effect<MessageRow | null, StorageError>;
    readonly findMessageById: (
      messageId: MessageId,
    ) => Effect.Effect<MessageRow | null, StorageError>;
    readonly listCustomerMessages: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly threadId: ThreadId;
      readonly after?: Cursor;
      readonly limit?: number;
    }) => Effect.Effect<ListMessagesResponseV1, StorageError | InvalidRequest | Conflict>;
    readonly listCustomerThreads: (
      input: ListCustomerThreadsInput,
    ) => Effect.Effect<ListThreadsResponseV1, StorageError>;
    readonly listCustomerThreadStatuses: (
      input: ListCustomerThreadsInput,
    ) => Effect.Effect<ListThreadStatusesResponseV1, StorageError>;
    readonly acknowledgeCustomerRead: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly threadId: ThreadId;
      readonly cursor: Cursor;
    }) => Effect.Effect<boolean, StorageError | InvalidRequest>;
    readonly listAgentThreads: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly state?: "open" | "closed";
      readonly cursor?: AgentThreadCursor;
      readonly limit: number;
    }) => Effect.Effect<
      {
        readonly rows: readonly { readonly thread: ThreadRow; readonly visitor: VisitorRow }[];
        readonly hasMore: boolean;
      },
      StorageError
    >;
    readonly listAgentThreadMessages: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly threadId: ThreadId;
      readonly cursor: number;
      readonly limit: number;
    }) => Effect.Effect<
      { readonly rows: readonly MessageRow[]; readonly hasMore: boolean },
      StorageError
    >;
  }
>()("respondkit/ConversationsRepo") {
  static layer = Layer.effect(
    ConversationsRepo,
    Effect.gen(function* () {
      const db = yield* Db;

      const createThread = Effect.fn("ConversationsRepo.createThread")(function* (
        input: CreateThreadInput,
      ) {
        yield* db.query("conversations.insertThread", (client) =>
          client
            .insert(threads)
            .values({
              id: input.id,
              workspaceId: input.workspaceId,
              inboxId: input.inboxId,
              visitorId: input.visitorId,
              clientThreadId: input.clientThreadId,
              customerLanguage: input.customerLanguage,
              customerLanguageUpdatedAt: input.customerLanguage == null ? null : input.createdAt,
              createdAt: input.createdAt,
              updatedAt: input.createdAt,
              lastActivityAt: input.createdAt,
            })
            .onConflictDoNothing(),
        );

        const [thread] = yield* db.query("conversations.findCreatedThread", (client) =>
          client
            .select()
            .from(threads)
            .where(
              and(
                eq(threads.workspaceId, input.workspaceId),
                eq(threads.inboxId, input.inboxId),
                eq(threads.visitorId, input.visitorId),
                eq(threads.clientThreadId, input.clientThreadId),
              ),
            )
            .limit(1),
        );

        if (!thread || thread.id !== input.id) {
          return yield* new Conflict({
            message: "Thread conflicts with an existing thread identity",
          });
        }
        return thread;
      });

      const findThreadById = Effect.fn("ConversationsRepo.findThreadById")(function* (input: {
        readonly workspaceId: WorkspaceId;
        readonly inboxId: InboxId;
        readonly threadId: ThreadId;
      }) {
        const [thread] = yield* db.query("conversations.findThreadById", (client) =>
          client.select().from(threads).where(threadScope(input)).limit(1),
        );
        return thread ?? null;
      });

      const findOwnedThread = Effect.fn("ConversationsRepo.findOwnedThread")(function* (input: {
        readonly workspaceId: WorkspaceId;
        readonly inboxId: InboxId;
        readonly threadId: ThreadId;
        readonly visitorId: VisitorId;
        readonly customerId?: string;
      }) {
        const [row] = yield* db.query("conversations.findOwnedThread", (client) =>
          client
            .select({
              thread: threads,
              ownerCustomerId: visitorCustomers.customerId,
            })
            .from(threads)
            .leftJoin(
              visitorCustomers,
              and(
                eq(visitorCustomers.visitorId, threads.visitorId),
                eq(visitorCustomers.workspaceId, threads.workspaceId),
                eq(visitorCustomers.inboxId, threads.inboxId),
              ),
            )
            .where(threadScope(input))
            .limit(1),
        );

        if (row === undefined) {
          return null;
        }
        const ownedByVisitor = row.thread.visitorId === input.visitorId;
        const ownedByCustomer =
          input.customerId !== undefined && row.ownerCustomerId === input.customerId;
        return ownedByVisitor || ownedByCustomer ? row.thread : null;
      });

      const findCustomerMessageByClientId = Effect.fn(
        "ConversationsRepo.findCustomerMessageByClientId",
      )(function* (input: {
        readonly workspaceId: WorkspaceId;
        readonly inboxId: InboxId;
        readonly threadId: ThreadId;
        readonly clientMessageId: ClientMessageId;
      }) {
        const [message] = yield* db.query("conversations.findCustomerMessageByClientId", (client) =>
          client
            .select()
            .from(messages)
            .where(
              and(
                eq(messages.workspaceId, input.workspaceId),
                eq(messages.inboxId, input.inboxId),
                eq(messages.threadId, input.threadId),
                eq(messages.clientMessageId, input.clientMessageId),
                eq(messages.direction, "customer_to_operator"),
              ),
            )
            .limit(1),
        );
        return message ?? null;
      });

      const findMessageById = Effect.fn("ConversationsRepo.findMessageById")(function* (
        messageId: MessageId,
      ) {
        const row = yield* db.query("conversations.findMessageById", (client) =>
          client.select().from(messages).where(eq(messages.id, messageId)).get(),
        );
        return row ?? null;
      });

      const recoverCustomerMessage = Effect.fn("ConversationsRepo.recoverCustomerMessage")(
        function* (message: MessageRow, recoveredAt: Date) {
          if (
            message.processingStatus === "succeeded" &&
            message.customerAvailability === "available"
          ) {
            return message;
          }

          const scope = messageScope({
            workspaceId: message.workspaceId,
            inboxId: message.inboxId,
            threadId: message.threadId,
            messageId: message.id,
          });
          const acceptedAtMs = message.acceptedAt.getTime();

          const [updated] = yield* db.batch("conversations.recoverCustomerMessage", (client) => [
            client
              .update(messages)
              .set({
                processingGeneration: sql`${messages.processingGeneration} + 1`,
                customerVisibleText: sql`coalesce(${messages.customerVisibleText}, ${messages.originalText})`,
                operatorVisibleText: sql`coalesce(${messages.operatorVisibleText}, ${messages.originalText})`,
                processingStatus: "succeeded",
                customerAvailability: "available",
                failureStage: null,
                failureCode: null,
                updatedAt: recoveredAt,
              })
              .where(
                and(
                  scope,
                  sql`(${messages.processingStatus} != 'succeeded' or ${messages.customerAvailability} != 'available')`,
                ),
              )
              .returning(),
            client
              .insert(customerTranscriptEntries)
              .select(
                client
                  .select({
                    rowId: sql<number>`null`.as("row_id"),
                    workspaceId: messages.workspaceId,
                    inboxId: messages.inboxId,
                    threadId: messages.threadId,
                    messageId: messages.id,
                    processingGeneration: messages.processingGeneration,
                    eventKind: sql<"available">`'available'`.as("event_kind"),
                    eventAt: messages.updatedAt,
                  })
                  .from(messages)
                  .where(
                    and(
                      scope,
                      eq(messages.processingStatus, "succeeded"),
                      eq(messages.customerAvailability, "available"),
                      sql`${messages.customerVisibleText} is not null`,
                    ),
                  ),
              )
              .onConflictDoNothing(),
            client
              .update(threads)
              .set({
                lastActivityAt: sql`max(${threads.lastActivityAt}, ${acceptedAtMs})`,
                updatedAt: sql`max(${threads.updatedAt}, ${acceptedAtMs})`,
                lastCustomerAt: sql`case
                  when ${threads.lastCustomerAt} is null then ${acceptedAtMs}
                  else max(${threads.lastCustomerAt}, ${acceptedAtMs})
                end`,
              })
              .where(threadScope(message)),
          ]);

          if (updated[0] !== undefined) {
            return updated[0];
          }

          const [current] = yield* db.query("conversations.findRecoveredMessage", (client) =>
            client.select().from(messages).where(scope).limit(1),
          );
          return current ?? message;
        },
      );

      const createCustomerMessage = Effect.fn("ConversationsRepo.createCustomerMessage")(function* (
        input: CreateCustomerMessageInput,
      ) {
        const attachments = input.attachments ? [...input.attachments] : [];
        const workflowInstanceId = WorkflowInstanceIdSchema.safeParse(input.id);
        if (!workflowInstanceId.success) {
          return yield* new StorageError({
            operation: "conversations.parseWorkflowInstanceId",
            cause: workflowInstanceId.error,
          });
        }
        const canonicalAcceptedAt = sql<number>`coalesce(
          (select ${messages.acceptedAt}
            from ${messages}
            where ${messages.id} = ${input.id}
              and ${messages.workspaceId} = ${input.workspaceId}
              and ${messages.inboxId} = ${input.inboxId}
              and ${messages.threadId} = ${input.threadId}
            limit 1),
          ${threads.lastActivityAt}
        )`;

        const [inserted] = yield* db.batch("conversations.createCustomerMessage", (client) => [
          client
            .insert(messages)
            .values({
              id: input.id,
              workspaceId: input.workspaceId,
              inboxId: input.inboxId,
              threadId: input.threadId,
              clientMessageId: input.clientMessageId,
              workflowInstanceId: workflowInstanceId.data,
              direction: "customer_to_operator",
              originalText: input.originalText,
              attachments,
              originalLanguage: null,
              customerVisibleText: input.originalText,
              customerVisibleLanguage: input.localeHint ?? null,
              operatorVisibleText: input.originalText,
              acceptedAt: input.acceptedAt,
              processingGeneration: 1,
              processingStatus: "succeeded",
              customerAvailability: "available",
              operatorProjectionStatus: "not_applicable",
              discordAuditStatus: "not_applicable",
              createdAt: input.acceptedAt,
              updatedAt: input.acceptedAt,
            })
            .onConflictDoNothing()
            .returning(),
          client
            .insert(customerTranscriptEntries)
            .select(
              client
                .select({
                  rowId: sql<number>`null`.as("row_id"),
                  workspaceId: messages.workspaceId,
                  inboxId: messages.inboxId,
                  threadId: messages.threadId,
                  messageId: messages.id,
                  processingGeneration: messages.processingGeneration,
                  eventKind: sql<"available">`'available'`.as("event_kind"),
                  eventAt: messages.updatedAt,
                })
                .from(messages)
                .where(
                  and(
                    messageScope({
                      workspaceId: input.workspaceId,
                      inboxId: input.inboxId,
                      threadId: input.threadId,
                      messageId: input.id,
                    }),
                    eq(messages.processingGeneration, 1),
                    eq(messages.processingStatus, "succeeded"),
                    sql`${messages.customerVisibleText} is not null`,
                  ),
                ),
            )
            .onConflictDoNothing(),
          client
            .update(threads)
            .set({
              lastActivityAt: sql`max(${threads.lastActivityAt}, ${canonicalAcceptedAt})`,
              updatedAt: sql`max(${threads.updatedAt}, ${canonicalAcceptedAt})`,
              lastCustomerAt: sql`case
                when ${threads.lastCustomerAt} is null then ${canonicalAcceptedAt}
                else max(${threads.lastCustomerAt}, ${canonicalAcceptedAt})
              end`,
            })
            .where(threadScope(input)),
        ]);

        const created = inserted[0];
        if (created !== undefined) {
          return {
            inserted: true,
            immutablePayloadMatches: true,
            message: created,
          };
        }

        const canonical = yield* findCustomerMessageByClientId({
          workspaceId: input.workspaceId,
          inboxId: input.inboxId,
          threadId: input.threadId,
          clientMessageId: input.clientMessageId,
        });

        if (!canonical || canonical.id !== input.id) {
          return yield* new Conflict({
            message: "Message conflicts with an existing message identity",
          });
        }

        const immutablePayloadMatches =
          canonical.originalText === input.originalText &&
          JSON.stringify(canonical.attachments) === JSON.stringify(attachments);

        const resolved = immutablePayloadMatches
          ? yield* recoverCustomerMessage(canonical, input.acceptedAt)
          : canonical;

        return {
          inserted: false,
          immutablePayloadMatches,
          message: resolved,
        };
      });

      const listCustomerMessages = Effect.fn("ConversationsRepo.listCustomerMessages")(
        function* (input: {
          readonly workspaceId: WorkspaceId;
          readonly inboxId: InboxId;
          readonly threadId: ThreadId;
          readonly after?: Cursor;
          readonly limit?: number;
        }) {
          const after = parseTranscriptCursor(input.after ?? ("0" as Cursor));
          if (after === null) {
            return yield* new InvalidRequest({
              message: "Message cursor is outside the supported integer range",
            });
          }
          const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
          const fetched = yield* db.query("conversations.listCustomerMessages", (client) =>
            client
              .select({
                cursor: customerTranscriptEntries.rowId,
                eventKind: customerTranscriptEntries.eventKind,
                message: messages,
              })
              .from(customerTranscriptEntries)
              .innerJoin(
                messages,
                and(
                  eq(messages.id, customerTranscriptEntries.messageId),
                  eq(messages.workspaceId, customerTranscriptEntries.workspaceId),
                  eq(messages.inboxId, customerTranscriptEntries.inboxId),
                  eq(messages.threadId, customerTranscriptEntries.threadId),
                ),
              )
              .where(
                and(
                  eq(customerTranscriptEntries.workspaceId, input.workspaceId),
                  eq(customerTranscriptEntries.inboxId, input.inboxId),
                  eq(customerTranscriptEntries.threadId, input.threadId),
                  gt(customerTranscriptEntries.rowId, after),
                ),
              )
              .orderBy(asc(customerTranscriptEntries.rowId))
              .limit(limit + 1),
          );

          const page = fetched.slice(0, limit);
          const nextCursor = String(page.at(-1)?.cursor ?? after) as Cursor;
          const projected = [];
          for (const { eventKind, message } of page) {
            const dto = toCustomerMessageV1(message);
            if (dto === null) {
              return yield* new Conflict({
                message: "Message cannot be projected to a customer DTO",
              });
            }
            projected.push({ ...dto, state: eventKind });
          }

          return {
            threadId: input.threadId,
            messages: sortMessagesForDisplay(projected),
            nextCursor,
            hasMore: fetched.length > limit,
          };
        },
      );

      const queryCustomerThreadRows = Effect.fn("ConversationsRepo.queryCustomerThreadRows")(
        function* (input: ListCustomerThreadsInput) {
          const rows = yield* db.query("conversations.listCustomerThreadRows", (client) => {
            const ownership =
              input.customerId === undefined
                ? eq(threads.visitorId, input.visitorId)
                : inArray(
                    threads.visitorId,
                    client
                      .select({ id: visitorCustomers.visitorId })
                      .from(visitorCustomers)
                      .where(
                        and(
                          eq(visitorCustomers.customerId, input.customerId),
                          eq(visitorCustomers.workspaceId, input.workspaceId),
                          eq(visitorCustomers.inboxId, input.inboxId),
                        ),
                      ),
                  );
            return client
              .select()
              .from(threads)
              .where(
                and(
                  eq(threads.workspaceId, input.workspaceId),
                  eq(threads.inboxId, input.inboxId),
                  ownership,
                  input.after === undefined ? undefined : gt(threads.id, input.after),
                ),
              )
              .orderBy(asc(threads.id))
              .limit(101);
          });
          const page = rows.slice(0, 100);
          return {
            rows: page,
            ...(rows.length > 100 ? { nextCursor: page.at(-1)!.id } : {}),
          };
        },
      );

      const listCustomerThreads = Effect.fn("ConversationsRepo.listCustomerThreads")(function* (
        input: ListCustomerThreadsInput,
      ) {
        const page = yield* queryCustomerThreadRows(input);
        return {
          threads: page.rows.map(toCustomerThreadV1),
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      });

      const listCustomerThreadStatuses = Effect.fn("ConversationsRepo.listCustomerThreadStatuses")(
        function* (input: ListCustomerThreadsInput) {
          const page = yield* queryCustomerThreadRows(input);
          return {
            threads: page.rows.map((row) => ({
              thread: toCustomerThreadV1(row),
              latestReplyCursor: String(row.latestReplyCursor) as Cursor,
            })),
            ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
          };
        },
      );

      const acknowledgeCustomerRead = Effect.fn("ConversationsRepo.acknowledgeCustomerRead")(
        function* (input: {
          readonly workspaceId: WorkspaceId;
          readonly inboxId: InboxId;
          readonly threadId: ThreadId;
          readonly cursor: Cursor;
        }) {
          const cursor = parseTranscriptCursor(input.cursor);
          if (cursor === null) {
            return yield* new InvalidRequest({
              message: "Read cursor is outside the supported integer range",
            });
          }
          if (cursor === 0) {
            return true;
          }
          const [entry] = yield* db.query("conversations.findTranscriptCursor", (client) =>
            client
              .select({ cursor: customerTranscriptEntries.rowId })
              .from(customerTranscriptEntries)
              .where(
                and(
                  eq(customerTranscriptEntries.workspaceId, input.workspaceId),
                  eq(customerTranscriptEntries.inboxId, input.inboxId),
                  eq(customerTranscriptEntries.threadId, input.threadId),
                  eq(customerTranscriptEntries.rowId, cursor),
                ),
              )
              .limit(1),
          );
          if (!entry) {
            return false;
          }
          yield* db.query("conversations.acknowledgeCustomerRead", (client) =>
            client
              .update(threads)
              .set({ customerReadCursor: sql`max(${threads.customerReadCursor}, ${cursor})` })
              .where(threadScope(input)),
          );
          return true;
        },
      );

      const listAgentThreads = Effect.fn("ConversationsRepo.listAgentThreads")(function* (input: {
        readonly workspaceId: WorkspaceId;
        readonly inboxId: InboxId;
        readonly state?: "open" | "closed";
        readonly cursor?: AgentThreadCursor;
        readonly limit: number;
      }) {
        const rows = yield* db.query("conversations.listAgentThreads", (client) =>
          client
            .select({
              thread: threads,
              visitor: visitors,
            })
            .from(threads)
            .innerJoin(
              visitors,
              and(
                eq(visitors.id, threads.visitorId),
                eq(visitors.inboxId, threads.inboxId),
                eq(visitors.workspaceId, threads.workspaceId),
              ),
            )
            .where(
              and(
                eq(threads.workspaceId, input.workspaceId),
                eq(threads.inboxId, input.inboxId),
                input.state ? eq(threads.status, input.state) : undefined,
                input.cursor
                  ? and(
                      lte(threads.lastActivityAt, new Date(input.cursor.at)),
                      or(
                        lt(threads.lastActivityAt, new Date(input.cursor.at)),
                        and(
                          eq(threads.lastActivityAt, new Date(input.cursor.at)),
                          lt(threads.id, input.cursor.id),
                        ),
                      ),
                    )
                  : undefined,
              ),
            )
            .orderBy(desc(threads.lastActivityAt), desc(threads.id))
            .limit(input.limit + 1),
        );
        return {
          rows: rows.slice(0, input.limit),
          hasMore: rows.length > input.limit,
        };
      });

      const listAgentThreadMessages = Effect.fn("ConversationsRepo.listAgentThreadMessages")(
        function* (input: {
          readonly workspaceId: WorkspaceId;
          readonly inboxId: InboxId;
          readonly threadId: ThreadId;
          readonly cursor: number;
          readonly limit: number;
        }) {
          const fetched = yield* db.query("conversations.listAgentThreadMessages", (client) =>
            client
              .select()
              .from(messages)
              .where(
                and(
                  eq(messages.workspaceId, input.workspaceId),
                  eq(messages.inboxId, input.inboxId),
                  eq(messages.threadId, input.threadId),
                  gt(messages.rowId, input.cursor),
                ),
              )
              .orderBy(asc(messages.rowId))
              .limit(input.limit + 1),
          );
          return {
            rows: fetched.slice(0, input.limit),
            hasMore: fetched.length > input.limit,
          };
        },
      );

      return {
        createThread,
        findThreadById,
        findOwnedThread,
        createCustomerMessage,
        recoverCustomerMessage,
        findCustomerMessageByClientId,
        findMessageById,
        listCustomerMessages,
        listCustomerThreads,
        listCustomerThreadStatuses,
        acknowledgeCustomerRead,
        listAgentThreads,
        listAgentThreadMessages,
      };
    }),
  );
}
