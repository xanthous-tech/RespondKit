import { it } from "@effect/vitest";
import type { ThreadId } from "@respondkit/protocol";
import { env } from "cloudflare:test";
import { Clock, Effect, Layer } from "effect";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import {
  createCustomerFixture,
  createTestEnv,
  seedTopology,
  TEST_TOPOLOGY,
} from "../../test/fixtures";
import { sha256Hex } from "../domain/crypto";
import { createHttpApp } from "../http";
import { buildBackendLayer } from "./boundary";
import { Conflict, EmailError, InvalidRequest, StorageError } from "./errors";
import { postAgentReply } from "./operations/agent";
import { deliverPendingEmails } from "./operations/email";
import { parseRequestJson } from "./operations/request-parsing";
import { EmailSender } from "./services/email-sender";

const agentToken = "effect-ops-test-agent-token";

beforeEach(async () => {
  await seedTopology();
});

describe("Effect operations", () => {
  it.effect(
    "returns 202 available on replay of an already-available legacy agent reply even when the thread is closed",
    () =>
      Effect.gen(function* () {
        const closedCustomer = yield* Effect.promise(() => createCustomerFixture());
        const tokenHash = yield* Effect.promise(() => sha256Hex(agentToken));
        const apiEnv = createTestEnv({
          [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: tokenHash,
          [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
        });

        const closedAt = yield* Clock.currentTimeMillis;
        yield* Effect.promise(() =>
          env.DB.batch([
            env.DB.prepare("UPDATE thread SET status='closed', closed_at=? WHERE id=?").bind(
              closedAt,
              closedCustomer.threadId,
            ),
            env.DB.prepare(
              `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
               VALUES ('msg_agent_closed_avail_failed',?,?,?,'idem_closed_avail_failed',?,'{}',1000)`,
            ).bind(
              TEST_TOPOLOGY.workspaceId,
              TEST_TOPOLOGY.inboxId,
              closedCustomer.threadId,
              JSON.stringify({
                threadId: closedCustomer.threadId,
                text: "Published before audit failed",
                translate: "off",
              }),
            ),
            env.DB.prepare(
              `INSERT INTO message(
                 id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,author_name,
                 original_text,reply_translation,reply_translation_request,customer_visible_text,operator_visible_text,
                 accepted_at,processing_generation,processing_status,customer_availability,discord_audit_status,
                 failure_stage,failure_code,created_at,updated_at
               ) VALUES ('msg_agent_closed_avail_failed',?,?,?,'wf_closed_avail','operator_to_customer','agent','Helper','Published before audit failed','off','off','Published before audit failed','Published before audit failed',1000,1,'failed','available','failed','discord_audit','discord_500',1000,1000)`,
            ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, closedCustomer.threadId),
          ]),
        );

        const opResult = yield* postAgentReply({
          authorization: `Bearer ${agentToken}`,
          threadId: closedCustomer.threadId as ThreadId,
          body: Effect.succeed({
            text: "Published before audit failed",
            idempotencyKey: "idem_closed_avail_failed",
          }),
        }).pipe(Effect.provide(buildBackendLayer(apiEnv)));

        expect(opResult).toEqual({
          messageId: "msg_agent_closed_avail_failed",
          status: "available",
          acceptance: "existing",
          workflowStatus: null,
          processingStatus: "failed",
          failureCode: "discord_500",
        });

        const httpResponse = yield* Effect.promise(async () =>
          createHttpApp().request(
            `/v1/agent/threads/${closedCustomer.threadId}/replies`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${agentToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                text: "Published before audit failed",
                idempotencyKey: "idem_closed_avail_failed",
              }),
            },
            apiEnv,
          ),
        );
        expect(httpResponse.status).toBe(202);
        expect(yield* Effect.promise(() => httpResponse.json())).toEqual(opResult);

        const conflictErr = yield* Effect.flip(
          postAgentReply({
            authorization: `Bearer ${agentToken}`,
            threadId: closedCustomer.threadId as ThreadId,
            body: Effect.succeed({
              text: "Mutated payload",
              idempotencyKey: "idem_closed_avail_failed",
            }),
          }).pipe(Effect.provide(buildBackendLayer(apiEnv))),
        );
        expect(conflictErr).toBeInstanceOf(Conflict);
      }),
  );

  it.effect(
    "holds email deliveries in unknown state when injected EmailSender fails with EmailError",
    () =>
      Effect.gen(function* () {
        const customer = yield* Effect.promise(() => createCustomerFixture());
        const tokenHash = yield* Effect.promise(() => sha256Hex(agentToken));
        const apiEnv = createTestEnv({
          [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: tokenHash,
          [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
        });

        yield* Effect.promise(() =>
          env.DB.prepare("UPDATE inbox SET email_config=? WHERE id=?")
            .bind(
              JSON.stringify({
                from: "support@example.test",
                name: "Example",
                replyDomain: "reply.example.test",
                unreadDelaySeconds: 600,
              }),
              TEST_TOPOLOGY.inboxId,
            )
            .run(),
        );

        const created = yield* postAgentReply({
          authorization: `Bearer ${agentToken}`,
          threadId: customer.threadId as ThreadId,
          body: Effect.succeed({ text: "Check inbox", idempotencyKey: "email-fail-inject" }),
        }).pipe(Effect.provide(buildBackendLayer(apiEnv)));
        expect(created.acceptance).toBe("created");

        yield* Effect.promise(() =>
          env.DB.prepare("UPDATE email_delivery SET due_at=0 WHERE message_id=?")
            .bind(created.messageId)
            .run(),
        );

        const sendSpy = vi.fn(() =>
          Effect.fail(new EmailError({ operation: "email.send", cause: "provider timeout" })),
        );
        const failingLayer = Layer.merge(
          buildBackendLayer(apiEnv),
          Layer.succeed(EmailSender, {
            isConfigured: true,
            send: sendSpy,
          }),
        );

        yield* deliverPendingEmails().pipe(Effect.provide(failingLayer));
        yield* deliverPendingEmails().pipe(Effect.provide(failingLayer));

        expect(sendSpy).toHaveBeenCalledTimes(1);
        expect(
          yield* Effect.promise(() =>
            env.DB.prepare("SELECT status FROM email_delivery WHERE message_id=?")
              .bind(created.messageId)
              .first("status"),
          ),
        ).toBe("unknown");
      }),
  );

  it.effect("propagates StorageError cleanly through operations when D1 fails", () =>
    Effect.gen(function* () {
      const brokenDb = {
        prepare() {
          return {
            bind() {
              return this;
            },
            first: async () => {
              throw new Error("simulated d1 failure");
            },
            all: async () => {
              throw new Error("simulated d1 failure");
            },
            run: async () => {
              throw new Error("simulated d1 failure");
            },
            raw: async () => {
              throw new Error("simulated d1 failure");
            },
          };
        },
        batch: async () => {
          throw new Error("simulated d1 failure");
        },
      } as unknown as D1Database;

      const tokenHash = yield* Effect.promise(() => sha256Hex(agentToken));
      const brokenEnv = {
        ...createTestEnv({ DB: brokenDb }),
        [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: tokenHash,
      };

      const error = yield* Effect.flip(
        postAgentReply({
          authorization: `Bearer ${agentToken}`,
          threadId: "thread_any" as ThreadId,
          body: Effect.succeed({ text: "Hello", idempotencyKey: "k1" }),
        }).pipe(Effect.provide(buildBackendLayer(brokenEnv))),
      );
      expect(error).toBeInstanceOf(StorageError);
    }),
  );

  it.effect("rejects oversized or unreadable JSON request bodies cleanly", () =>
    Effect.gen(function* () {
      const readError = yield* Effect.flip(
        Effect.asVoid(
          parseRequestJson(async () => {
            throw new Error("stream closed");
          }),
        ),
      );
      expect(readError).toBeInstanceOf(InvalidRequest);

      const tooLarge = yield* Effect.flip(
        Effect.asVoid(parseRequestJson(async () => "x".repeat(100), { maxLength: 50 })),
      );
      expect(tooLarge).toBeInstanceOf(InvalidRequest);
      expect(tooLarge.message).toBe("Request is too large");
    }),
  );
});
