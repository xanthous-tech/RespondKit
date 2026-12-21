import {
  WorkflowInstanceIdSchema,
  type AttachmentV1,
  type ClientMessageId,
  type ClientThreadId,
  type Cursor,
  type InboxId,
  type ListMessagesResponseV1,
  type MessageId,
  type MessageV1,
  type ThreadId,
  type VisitorId,
  type WorkspaceId,
} from "@respondkit/protocol";
import { visitorCustomers } from "@respondkit/workspaces";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";

import { sortMessagesForDisplay, toCustomerMessageState } from "./domain";
import {
  customerTranscriptEntries,
  messages,
  threads,
  type MessageRow,
  type ThreadRow,
} from "./schema";

export interface CreateThreadInput {
  readonly id: ThreadId;
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly clientThreadId: ClientThreadId;
  readonly createdAt: Date;
  readonly customerLanguage?: string | null;
}

export class ThreadIdentityConflictError extends Error {
  override readonly name = "ThreadIdentityConflictError";

  constructor(threadId: ThreadId) {
    super(`Thread ${threadId} conflicts with an existing thread identity`);
  }
}

export class MessageIdentityConflictError extends Error {
  override readonly name = "MessageIdentityConflictError";

  constructor(messageId: MessageId) {
    super(`Message ${messageId} conflicts with an existing message identity`);
  }
}

export class MessageStateConflictError extends Error {
  override readonly name = "MessageStateConflictError";

  constructor(messageId: MessageId, operation: string) {
    super(`Message ${messageId} cannot ${operation} from its current state`);
  }
}

export async function createThread(
  db: DrizzleD1Database,
  input: CreateThreadInput,
): Promise<ThreadRow> {
  await db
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
    .onConflictDoNothing();

  const [thread] = await db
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
    .limit(1);

  if (!thread || thread.id !== input.id) {
    throw new ThreadIdentityConflictError(input.id);
  }

  return thread;
}

export async function findThreadById(
  db: DrizzleD1Database,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly inboxId: InboxId;
    readonly threadId: ThreadId;
  },
): Promise<ThreadRow | null> {
  const [thread] = await db.select().from(threads).where(threadScope(input)).limit(1);

  return thread ?? null;
}

export async function findOwnedThread(
  db: DrizzleD1Database,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly inboxId: InboxId;
    readonly threadId: ThreadId;
    readonly visitorId: VisitorId;
    readonly customerId?: string;
  },
): Promise<ThreadRow | null> {
  const [row] = await db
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
    .limit(1);

  if (row === undefined) {
    return null;
  }

  const ownedByVisitor = row.thread.visitorId === input.visitorId;
  const ownedByCustomer =
    input.customerId !== undefined && row.ownerCustomerId === input.customerId;
  if (!ownedByVisitor && !ownedByCustomer) {
    return null;
  }

  return row.thread;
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

export interface CreateCustomerMessageInput {
  readonly id: MessageId;
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly threadId: ThreadId;
  readonly clientMessageId: ClientMessageId;
  readonly acceptedAt: Date;
  readonly originalText: string;
  readonly attachments?: AttachmentV1[];
  readonly localeHint?: string | null;
}

export interface CustomerMessageCreationResult {
  readonly inserted: boolean;
  readonly immutablePayloadMatches: boolean;
  readonly message: MessageRow;
}

export async function createCustomerMessage(
  db: DrizzleD1Database,
  input: CreateCustomerMessageInput,
): Promise<CustomerMessageCreationResult> {
  const attachments = input.attachments ?? [];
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

  const [inserted] = await db.batch([
    db
      .insert(messages)
      .values({
        id: input.id,
        workspaceId: input.workspaceId,
        inboxId: input.inboxId,
        threadId: input.threadId,
        clientMessageId: input.clientMessageId,
        workflowInstanceId: WorkflowInstanceIdSchema.parse(input.id),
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
    db
      .insert(customerTranscriptEntries)
      .select(
        db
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
    db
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

  const canonical = await findCustomerMessageByClientId(db, {
    workspaceId: input.workspaceId,
    inboxId: input.inboxId,
    threadId: input.threadId,
    clientMessageId: input.clientMessageId,
  });

  if (!canonical || canonical.id !== input.id) {
    throw new MessageIdentityConflictError(input.id);
  }

  const immutablePayloadMatches =
    canonical.originalText === input.originalText &&
    JSON.stringify(canonical.attachments) === JSON.stringify(attachments);

  const resolved = immutablePayloadMatches
    ? await recoverCustomerMessage(db, canonical, input.acceptedAt)
    : canonical;

  return {
    inserted: false,
    immutablePayloadMatches,
    message: resolved,
  };
}

export async function recoverCustomerMessage(
  db: DrizzleD1Database,
  message: MessageRow,
  recoveredAt: Date,
): Promise<MessageRow> {
  if (message.processingStatus === "succeeded" && message.customerAvailability === "available") {
    return message;
  }

  const scope = messageScope({
    workspaceId: message.workspaceId,
    inboxId: message.inboxId,
    threadId: message.threadId,
    messageId: message.id,
  });
  const acceptedAtMs = message.acceptedAt.getTime();

  const [updated] = await db.batch([
    db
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
    db
      .insert(customerTranscriptEntries)
      .select(
        db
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
    db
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

  const [current] = await db.select().from(messages).where(scope).limit(1);
  return current ?? message;
}

export async function findCustomerMessageByClientId(
  db: DrizzleD1Database,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly inboxId: InboxId;
    readonly threadId: ThreadId;
    readonly clientMessageId: ClientMessageId;
  },
): Promise<MessageRow | null> {
  const [message] = await db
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
    .limit(1);

  return message ?? null;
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

export async function listCustomerMessages(
  db: DrizzleD1Database,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly inboxId: InboxId;
    readonly threadId: ThreadId;
    readonly after?: Cursor;
    readonly limit?: number;
  },
): Promise<ListMessagesResponseV1> {
  const after = parseCursor(input.after ?? "0");
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
  const fetched = await db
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
    .limit(limit + 1);

  const page = fetched.slice(0, limit);
  const nextCursor = String(page.at(-1)?.cursor ?? after) as Cursor;
  const projected = page.map(({ eventKind, message }) => ({
    ...toCustomerMessageV1(message),
    state: eventKind,
  }));

  return {
    threadId: input.threadId,
    messages: sortMessagesForDisplay(projected),
    nextCursor,
    hasMore: fetched.length > limit,
  };
}

function parseCursor(cursor: Cursor): number {
  const parsed = Number(cursor);

  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new RangeError("Message cursor is outside the supported integer range");
  }

  return parsed;
}

export function toCustomerMessageV1(message: MessageRow): MessageV1 {
  if (!message.customerVisibleText) {
    throw new MessageStateConflictError(message.id, "be projected to a customer DTO");
  }

  return {
    id: message.id,
    threadId: message.threadId,
    ...(message.clientMessageId == null ? {} : { clientMessageId: message.clientMessageId }),
    direction: message.direction,
    text: message.customerVisibleText,
    ...(message.attachments.length ? { attachments: message.attachments } : {}),
    ...(message.customerVisibleLanguage == null
      ? {}
      : { language: message.customerVisibleLanguage }),
    acceptedAt: message.acceptedAt.toISOString(),
    state: toCustomerMessageState(message),
  };
}

interface ListCustomerThreadsInput {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly customerId?: string;
  readonly after?: string;
}

async function queryCustomerThreadRows(db: DrizzleD1Database, input: ListCustomerThreadsInput) {
  const ownership =
    input.customerId === undefined
      ? eq(threads.visitorId, input.visitorId)
      : inArray(
          threads.visitorId,
          db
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
  const rows = await db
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
  const page = rows.slice(0, 100);
  return {
    rows: page,
    ...(rows.length > 100 ? { nextCursor: page.at(-1)!.id } : {}),
  };
}

export async function listCustomerThreads(db: DrizzleD1Database, input: ListCustomerThreadsInput) {
  const page = await queryCustomerThreadRows(db, input);
  return {
    threads: page.rows.map(toCustomerThreadV1),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

export function toCustomerThreadV1(thread: ThreadRow) {
  return {
    id: thread.id,
    clientThreadId: thread.clientThreadId,
    state: thread.status,
    createdAt: thread.createdAt.toISOString(),
    updatedAt: thread.updatedAt.toISOString(),
  };
}

export async function listCustomerThreadStatuses(
  db: DrizzleD1Database,
  input: ListCustomerThreadsInput,
) {
  const page = await queryCustomerThreadRows(db, input);
  return {
    threads: page.rows.map((row) => ({
      thread: toCustomerThreadV1(row),
      latestReplyCursor: String(row.latestReplyCursor) as Cursor,
    })),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  };
}

export async function acknowledgeCustomerRead(
  db: DrizzleD1Database,
  input: { workspaceId: WorkspaceId; inboxId: InboxId; threadId: ThreadId; cursor: Cursor },
): Promise<boolean> {
  const cursor = Number(input.cursor);
  if (cursor === 0) {
    return true;
  }
  const [entry] = await db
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
    .limit(1);
  if (!entry) {
    return false;
  }
  await db
    .update(threads)
    .set({ customerReadCursor: sql`max(${threads.customerReadCursor}, ${cursor})` })
    .where(
      and(
        eq(threads.id, input.threadId),
        eq(threads.workspaceId, input.workspaceId),
        eq(threads.inboxId, input.inboxId),
      ),
    );
  return true;
}
