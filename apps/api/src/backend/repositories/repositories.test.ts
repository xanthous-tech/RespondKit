import { it } from "@effect/vitest";
import type {
  ClientMessageId,
  ClientThreadId,
  Cursor,
  InboxId,
  InstallationId,
  MessageId,
  ThreadId,
  VisitorId,
  WorkflowInstanceId,
  WorkspaceId,
} from "@respondkit/protocol";
import { env } from "cloudflare:test";
import { DateTime, Effect, Layer } from "effect";
import { beforeEach, describe, expect } from "vite-plus/test";

import { seedTopology, TEST_ORIGIN, TEST_TOPOLOGY } from "../../../test/fixtures";
import { AttachmentError, EmailError, StorageError, Unavailable } from "../errors";
import { AttachmentsStore } from "../services/attachments-store";
import { Db } from "../services/db";
import { EmailSender } from "../services/email-sender";
import { ConversationsRepo } from "./conversations";
import { WorkspacesRepo } from "./workspaces";

const workspaceId = TEST_TOPOLOGY.workspaceId as WorkspaceId;
const inboxId = TEST_TOPOLOGY.inboxId as InboxId;
const visitorId = "visitor_repo_1" as VisitorId;
const installationId = "install_repo_1" as InstallationId;
const threadId = "thread_repo_1" as ThreadId;

const at = (ms: number) => DateTime.toDateUtc(DateTime.makeUnsafe(ms));

function repoLayer() {
  return Layer.mergeAll(WorkspacesRepo.layer, ConversationsRepo.layer).pipe(
    Layer.provide(Db.layer(env.DB)),
  );
}

beforeEach(async () => {
  await seedTopology();
});

describe("WorkspacesRepo and ConversationsRepo", () => {
  it.effect(
    "resolves inbox, origin allowlist, visitor upserts, customer links, aliases, and auth context",
    () =>
      Effect.gen(function* () {
        const workspaces = yield* WorkspacesRepo;

        const inbox = yield* workspaces.findInboxByPublicId(inboxId);
        expect(inbox?.workspaceId).toBe(workspaceId);
        expect(yield* workspaces.findInboxByPublicId("inbox_missing" as InboxId)).toBeNull();

        expect(
          yield* workspaces.isOriginAllowed({
            workspaceId,
            inboxId,
            origin: TEST_ORIGIN,
          }),
        ).toBe(true);
        expect(
          yield* workspaces.isOriginAllowed({
            workspaceId,
            inboxId,
            origin: "not-a-url",
          }),
        ).toBe(false);

        const visitor = yield* workspaces.upsertVisitor({
          id: visitorId,
          installationId,
          workspaceId,
          inboxId,
          observedAt: at(2_000),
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

        const linked = yield* workspaces.linkVisitorCustomer({
          workspaceId,
          inboxId,
          visitorId,
          userId: "user_1",
          now: at(2_000),
        });
        expect(linked?.userId).toBe("user_1");
        expect((yield* workspaces.findVisitorCustomer(visitorId))?.customerId).toBe(
          linked?.customerId,
        );

        expect(
          yield* workspaces.linkVisitorCustomer({
            workspaceId,
            inboxId,
            visitorId,
            userId: "different_user",
            now: at(2_000),
          }),
        ).toBeNull();

        yield* workspaces.recordVisitorAliases({
          visitorId,
          context: {
            userId: "user_1",
            posthogDistinctId: "ph_1",
            posthogSessionId: "sess_1",
          },
          now: at(2_000),
        });

        const auth = yield* workspaces.findCustomerAuthContext({
          workspaceId,
          inboxId,
          visitorId,
          origin: TEST_ORIGIN,
        });
        expect(auth?.originAllowed).toBe(true);
        expect(auth?.visitor?.id).toBe(visitorId);
        expect(auth?.customerId).toBe(linked?.customerId);

        const invalidOriginAuth = yield* workspaces.findCustomerAuthContext({
          workspaceId,
          inboxId,
          visitorId,
          origin: "not-a-url",
        });
        expect(invalidOriginAuth?.originAllowed).toBe(false);

        const missingInboxAuth = yield* workspaces.findCustomerAuthContext({
          workspaceId,
          inboxId: "inbox_missing" as InboxId,
          visitorId,
          origin: null,
        });
        expect(missingInboxAuth).toBeNull();

        yield* workspaces.revokeVisitorSessions(visitorId, 0);
        const afterRevoke = yield* workspaces.findCustomerAuthContext({
          workspaceId,
          inboxId,
          visitorId,
          origin: TEST_ORIGIN,
        });
        expect(afterRevoke?.visitor?.sessionVersion).toBe(1);
      }).pipe(Effect.provide(repoLayer())),
  );

  it.effect(
    "writes customer messages immediately available, updates thread timestamps, deduplicates replays, and recovers legacy rows",
    () =>
      Effect.gen(function* () {
        const workspaces = yield* WorkspacesRepo;
        const conversations = yield* ConversationsRepo;

        yield* workspaces.upsertVisitor({
          id: visitorId,
          installationId,
          workspaceId,
          inboxId,
          observedAt: at(500),
        });
        yield* conversations.createThread({
          id: threadId,
          workspaceId,
          inboxId,
          visitorId,
          clientThreadId: "client_thread_1" as ClientThreadId,
          createdAt: at(500),
        });

        const input = {
          id: "message_1" as MessageId,
          workspaceId,
          inboxId,
          threadId,
          clientMessageId: "client_message_1" as ClientMessageId,
          workflowInstanceId: "customer_workflow_1" as WorkflowInstanceId,
          acceptedAt: at(1_000),
          originalText: "Customer message 1",
        };
        const created = yield* conversations.createCustomerMessage(input);
        expect(created.inserted).toBe(true);
        expect(created.immutablePayloadMatches).toBe(true);
        expect(created.message).toMatchObject({
          id: input.id,
          workflowInstanceId: input.workflowInstanceId,
          customerVisibleLanguage: null,
          processingStatus: "succeeded",
          customerAvailability: "available",
          operatorProjectionStatus: "not_applicable",
          discordAuditStatus: "not_applicable",
          customerVisibleText: "Customer message 1",
          operatorVisibleText: "Customer message 1",
        });

        const threadAfter = yield* conversations.findThreadById({
          workspaceId,
          inboxId,
          threadId,
        });
        expect(threadAfter?.lastCustomerAt).toEqual(at(1_000));
        expect(threadAfter?.lastActivityAt).toEqual(at(1_000));

        const firstPage = yield* conversations.listCustomerMessages({
          workspaceId,
          inboxId,
          threadId,
        });
        expect(firstPage.messages).toEqual([
          expect.objectContaining({
            id: input.id,
            state: "available",
            text: "Customer message 1",
          }),
        ]);

        const replay = yield* conversations.createCustomerMessage({
          ...input,
          acceptedAt: at(99_000),
        });
        expect(replay.inserted).toBe(false);
        expect(replay.immutablePayloadMatches).toBe(true);
        expect(replay.message.acceptedAt).toEqual(input.acceptedAt);

        const conflict = yield* conversations.createCustomerMessage({
          ...input,
          originalText: "Mutated text",
        });
        expect(conflict.inserted).toBe(false);
        expect(conflict.immutablePayloadMatches).toBe(false);

        const afterFirst = yield* conversations.listCustomerMessages({
          workspaceId,
          inboxId,
          threadId,
          after: firstPage.nextCursor,
        });
        expect(afterFirst.messages).toEqual([]);

        const linked = yield* workspaces.linkVisitorCustomer({
          workspaceId,
          inboxId,
          visitorId,
          userId: "customer_user_1",
          now: at(1_000),
        });
        yield* Effect.promise(() =>
          env.DB.prepare("UPDATE thread SET latest_reply_cursor = 7 WHERE id = ?")
            .bind(threadId)
            .run(),
        );

        const statuses = yield* conversations.listCustomerThreadStatuses({
          workspaceId,
          inboxId,
          visitorId,
          customerId: linked!.customerId,
        });
        expect(statuses.threads).toHaveLength(1);
        expect(statuses.threads[0]?.latestReplyCursor).toBe("7");

        const listed = yield* conversations.listCustomerThreads({
          workspaceId,
          inboxId,
          visitorId,
        });
        expect(listed.threads.map((item) => item.id)).toEqual([threadId]);

        expect(
          yield* conversations.findOwnedThread({
            workspaceId,
            inboxId,
            threadId,
            visitorId: "other_visitor" as VisitorId,
            customerId: linked!.customerId,
          }),
        ).not.toBeNull();
        expect(
          yield* conversations.findOwnedThread({
            workspaceId,
            inboxId,
            threadId,
            visitorId: "other_visitor" as VisitorId,
          }),
        ).toBeNull();

        expect(
          yield* conversations.acknowledgeCustomerRead({
            workspaceId,
            inboxId,
            threadId,
            cursor: "0" as Cursor,
          }),
        ).toBe(true);
        expect(
          yield* conversations.acknowledgeCustomerRead({
            workspaceId,
            inboxId,
            threadId,
            cursor: firstPage.nextCursor,
          }),
        ).toBe(true);
        expect(
          yield* conversations.acknowledgeCustomerRead({
            workspaceId,
            inboxId,
            threadId,
            cursor: "999" as Cursor,
          }),
        ).toBe(false);

        yield* Effect.promise(() =>
          env.DB.batch([
            env.DB.prepare(
              `INSERT INTO message (
                id, workspace_id, inbox_id, thread_id, client_message_id, workflow_instance_id,
                direction, original_text, customer_visible_text, operator_visible_text,
                accepted_at, processing_generation, processing_status, customer_availability,
                failure_stage, failure_code, created_at, updated_at
              ) VALUES ('msg_legacy_failed', ?, ?, ?, 'cmsg_failed', 'wf_failed', 'customer_to_operator', 'Retry me', 'Retry me', NULL, 1000, 1, 'failed', 'available', 'discord_projection', 'discord_500', 1000, 1000)`,
            ).bind(workspaceId, inboxId, threadId),
            env.DB.prepare(
              `INSERT INTO customer_transcript_entry (
                workspace_id, inbox_id, thread_id, message_id, processing_generation, event_kind, event_at
              ) VALUES (?, ?, ?, 'msg_legacy_failed', 1, 'failed', 1000)`,
            ).bind(workspaceId, inboxId, threadId),
          ]),
        );

        const failedConflict = yield* conversations.createCustomerMessage({
          id: "msg_legacy_failed" as MessageId,
          workspaceId,
          inboxId,
          threadId,
          clientMessageId: "cmsg_failed" as ClientMessageId,
          workflowInstanceId: "wf_failed" as WorkflowInstanceId,
          acceptedAt: at(2_000),
          originalText: "Different payload",
        });
        expect(failedConflict.immutablePayloadMatches).toBe(false);
        expect(failedConflict.message.processingStatus).toBe("failed");

        const recovered = yield* conversations.createCustomerMessage({
          id: "msg_legacy_failed" as MessageId,
          workspaceId,
          inboxId,
          threadId,
          clientMessageId: "cmsg_failed" as ClientMessageId,
          workflowInstanceId: "wf_failed" as WorkflowInstanceId,
          acceptedAt: at(2_500),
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

        const staleSnapshot = {
          ...recovered.message,
          processingStatus: "failed" as const,
          customerAvailability: "available" as const,
        };
        const fallback = yield* conversations.recoverCustomerMessage(staleSnapshot, at(3_000));
        expect(fallback.processingStatus).toBe("succeeded");
        expect(fallback.processingGeneration).toBe(2);
      }).pipe(Effect.provide(repoLayer())),
  );

  it.effect("wraps D1, R2, and Email adapter errors in typed service failures", () =>
    Effect.gen(function* () {
      const brokenDb = {
        prepare() {
          return {
            bind() {
              return this;
            },
            first: async () => {
              throw new Error("d1 down");
            },
            all: async () => {
              throw new Error("d1 down");
            },
            run: async () => {
              throw new Error("d1 down");
            },
          };
        },
        batch: async () => {
          throw new Error("d1 batch down");
        },
      } as unknown as D1Database;

      const dbErr = yield* Effect.flip(
        Effect.flatMap(Db, (db) =>
          db.rawFirst<{ readonly one: number }>("test.first", { sql: "SELECT 1 AS one" }),
        ).pipe(Effect.provide(Db.layer(brokenDb))),
      );
      expect(dbErr).toBeInstanceOf(StorageError);

      const dbAllErr = yield* Effect.flip(
        Effect.flatMap(Db, (db) =>
          db.rawAll<{ readonly one: number }>("test.all", { sql: "SELECT 1 AS one" }),
        ).pipe(Effect.provide(Db.layer(brokenDb))),
      );
      expect(dbAllErr).toBeInstanceOf(StorageError);

      const dbBatchErr = yield* Effect.flip(
        Effect.flatMap(Db, (db) => db.rawBatch("test.batch", [{ sql: "SELECT 1" }])).pipe(
          Effect.provide(Db.layer(brokenDb)),
        ),
      );
      expect(dbBatchErr).toBeInstanceOf(StorageError);

      const unconfiguredR2Err = yield* Effect.flip(
        Effect.flatMap(AttachmentsStore, (store) => store.head("missing")).pipe(
          Effect.provide(AttachmentsStore.layer(undefined)),
        ),
      );
      expect(unconfiguredR2Err).toBeInstanceOf(Unavailable);

      const failingBucket = {
        head: async () => {
          throw new Error("r2 down");
        },
      } as unknown as R2Bucket;
      const r2Err = yield* Effect.flip(
        Effect.flatMap(AttachmentsStore, (store) => store.head("broken")).pipe(
          Effect.provide(AttachmentsStore.layer(failingBucket)),
        ),
      );
      expect(r2Err).toBeInstanceOf(AttachmentError);

      const unconfiguredEmailErr = yield* Effect.flip(
        Effect.flatMap(EmailSender, (sender) =>
          sender.send({
            from: "support@example.test",
            to: "user@example.test",
            replyTo: "reply@example.test",
            subject: "Hi",
            text: "Hello",
            headers: {},
          }),
        ).pipe(Effect.provide(EmailSender.layer(undefined))),
      );
      expect(unconfiguredEmailErr).toBeInstanceOf(EmailError);
    }),
  );
});
