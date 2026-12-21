import { Context, Effect, Layer } from "effect";

import { buildAgentReplyEnvelopeJson } from "../../domain/messages";
import type { StorageError } from "../errors";
import { Db, type RawStatement } from "../services/db";

export interface StoredAgentReplyRow {
  readonly message_id: string;
  readonly request_json: string;
}

export interface AgentReplyMessageScope {
  readonly messageId: string;
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly threadId: string;
  readonly nowMs: number;
}

function insertAgentMessageStatement(
  input: AgentReplyMessageScope & { readonly authorName: string; readonly text: string },
): RawStatement {
  return {
    sql: `INSERT INTO message(
       id,workspace_id,inbox_id,thread_id,client_message_id,workflow_instance_id,
       direction,attachments,author_kind,author_name,
       original_text,original_language,reply_translation,reply_translation_request,
       customer_visible_text,customer_visible_language,operator_visible_text,
       accepted_at,processing_generation,processing_status,customer_availability,
       operator_projection_status,discord_audit_status,created_at,updated_at
     )
     SELECT
       r.message_id,r.workspace_id,r.inbox_id,r.thread_id,NULL,r.message_id,
       'operator_to_customer','[]','agent',?,
       ?,NULL,'off','off',
       ?,NULL,?,
       ?,1,'succeeded','available',
       'not_applicable','not_applicable',?,?
     FROM agent_reply r
     JOIN thread t ON t.id=r.thread_id AND t.workspace_id=r.workspace_id AND t.inbox_id=r.inbox_id
     WHERE r.message_id=? AND r.workspace_id=? AND r.inbox_id=? AND r.thread_id=? AND t.status='open'
     ON CONFLICT DO NOTHING`,
    params: [
      input.authorName,
      input.text,
      input.text,
      input.text,
      input.nowMs,
      input.nowMs,
      input.nowMs,
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
    ],
  };
}

function insertAvailableTranscriptStatement(input: AgentReplyMessageScope): RawStatement {
  return {
    sql: `INSERT INTO customer_transcript_entry(
       workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at
     )
     SELECT workspace_id,inbox_id,thread_id,id,processing_generation,'available',updated_at
     FROM message
     WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=?
       AND processing_status='succeeded'
       AND customer_availability='available'
       AND customer_visible_text IS NOT NULL
     ON CONFLICT DO NOTHING`,
    params: [input.messageId, input.workspaceId, input.inboxId, input.threadId],
  };
}

function updateThreadAfterAgentReplyStatement(input: AgentReplyMessageScope): RawStatement {
  return {
    sql: `UPDATE thread
     SET
       last_activity_at = max(last_activity_at, (
         SELECT accepted_at FROM message
         WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
       )),
       updated_at = max(updated_at, (
         SELECT updated_at FROM message
         WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
       )),
       last_agent_at = CASE
         WHEN last_agent_at IS NULL THEN (
           SELECT accepted_at FROM message
           WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
         )
         ELSE max(last_agent_at, (
           SELECT accepted_at FROM message
           WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=? LIMIT 1
         ))
       END,
       latest_reply_cursor = max(
         latest_reply_cursor,
         coalesce((
           SELECT e.row_id FROM message m
           JOIN customer_transcript_entry e
             ON e.message_id = m.id
            AND e.processing_generation = m.processing_generation
            AND e.event_kind = 'available'
           WHERE m.id=?
           LIMIT 1
         ), latest_reply_cursor)
       )
     WHERE id=? AND workspace_id=? AND inbox_id=?
       AND EXISTS (
         SELECT 1 FROM message
         WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=?
       )`,
    params: [
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
      input.messageId,
      input.threadId,
      input.workspaceId,
      input.inboxId,
      input.messageId,
      input.workspaceId,
      input.inboxId,
      input.threadId,
    ],
  };
}

export class AgentRepo extends Context.Service<
  AgentRepo,
  {
    readonly incrementRateLimit: (
      tokenHash: string,
      window: number,
    ) => Effect.Effect<number | null, StorageError>;
    readonly findAgentReply: (
      inboxId: string,
      idempotencyKey: string,
    ) => Effect.Effect<StoredAgentReplyRow | null, StorageError>;
    readonly persistAgentReplyAtomically: (
      input: AgentReplyMessageScope & {
        readonly idempotencyKey: string;
        readonly canonicalRequest: string;
        readonly authorName: string;
        readonly text: string;
      },
    ) => Effect.Effect<boolean, StorageError>;
    readonly materializeAgentReplyMessage: (
      input: AgentReplyMessageScope & {
        readonly authorName: string;
        readonly text: string;
      },
    ) => Effect.Effect<void, StorageError>;
    readonly recoverAgentReplyMessage: (
      input: AgentReplyMessageScope,
    ) => Effect.Effect<void, StorageError>;
  }
>()("respondkit/AgentRepo") {
  static layer = Layer.effect(
    AgentRepo,
    Effect.gen(function* () {
      const db = yield* Db;

      const incrementRateLimit = Effect.fn("AgentRepo.incrementRateLimit")(function* (
        tokenHash: string,
        window: number,
      ) {
        const rate = yield* db.rawFirst<{ readonly count: number }>("agent.incrementRateLimit", {
          sql: `INSERT INTO agent_rate_limit(token_hash,window,count) VALUES (?,?,1)
              ON CONFLICT(token_hash) DO UPDATE SET window=excluded.window,
              count=CASE WHEN agent_rate_limit.window=excluded.window THEN agent_rate_limit.count+1 ELSE 1 END RETURNING count`,
          params: [tokenHash, window],
        });
        return rate?.count ?? null;
      });

      const findAgentReply = Effect.fn("AgentRepo.findAgentReply")(function* (
        inboxId: string,
        idempotencyKey: string,
      ) {
        return yield* db.rawFirst<StoredAgentReplyRow>("agent.findAgentReply", {
          sql: "SELECT message_id,request_json FROM agent_reply WHERE inbox_id=? AND idempotency_key=?",
          params: [inboxId, idempotencyKey],
        });
      });

      const persistAgentReplyAtomically = Effect.fn("AgentRepo.persistAgentReplyAtomically")(
        function* (
          input: AgentReplyMessageScope & {
            readonly idempotencyKey: string;
            readonly canonicalRequest: string;
            readonly authorName: string;
            readonly text: string;
          },
        ) {
          const envelopeJson = buildAgentReplyEnvelopeJson(input);
          const [insertedReply] = yield* db.rawBatch("agent.persistAgentReplyAtomically", [
            {
              sql: `INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at)
               SELECT ?,workspace_id,inbox_id,id,?,?,?,?
               FROM thread WHERE id=? AND workspace_id=? AND inbox_id=? AND status='open'
               ON CONFLICT(inbox_id,idempotency_key) DO NOTHING
               RETURNING message_id`,
              params: [
                input.messageId,
                input.idempotencyKey,
                input.canonicalRequest,
                envelopeJson,
                input.nowMs,
                input.threadId,
                input.workspaceId,
                input.inboxId,
              ],
            },
            insertAgentMessageStatement(input),
            insertAvailableTranscriptStatement(input),
            updateThreadAfterAgentReplyStatement(input),
          ]);
          return (insertedReply?.results?.length ?? 0) > 0;
        },
      );

      const materializeAgentReplyMessage = Effect.fn("AgentRepo.materializeAgentReplyMessage")(
        function* (
          input: AgentReplyMessageScope & {
            readonly authorName: string;
            readonly text: string;
          },
        ) {
          yield* db.rawBatch("agent.materializeAgentReplyMessage", [
            insertAgentMessageStatement(input),
            insertAvailableTranscriptStatement(input),
            updateThreadAfterAgentReplyStatement(input),
          ]);
        },
      );

      const recoverAgentReplyMessage = Effect.fn("AgentRepo.recoverAgentReplyMessage")(function* (
        input: AgentReplyMessageScope,
      ) {
        yield* db.rawBatch("agent.recoverAgentReplyMessage", [
          {
            sql: `UPDATE message
             SET
               processing_generation = processing_generation + 1,
               customer_visible_text = coalesce(customer_visible_text, original_text),
               operator_visible_text = coalesce(operator_visible_text, original_text),
               processing_status = 'succeeded',
               customer_availability = 'available',
               failure_stage = NULL,
               failure_code = NULL,
               updated_at = ?
             WHERE id=? AND workspace_id=? AND inbox_id=? AND thread_id=?
               AND (processing_status != 'succeeded' OR customer_availability != 'available')
               AND EXISTS (
                 SELECT 1 FROM thread t
                 WHERE t.id=? AND t.workspace_id=? AND t.inbox_id=? AND t.status='open'
               )`,
            params: [
              input.nowMs,
              input.messageId,
              input.workspaceId,
              input.inboxId,
              input.threadId,
              input.threadId,
              input.workspaceId,
              input.inboxId,
            ],
          },
          insertAvailableTranscriptStatement(input),
          updateThreadAfterAgentReplyStatement(input),
        ]);
      });

      return {
        incrementRateLimit,
        findAgentReply,
        persistAgentReplyAtomically,
        materializeAgentReplyMessage,
        recoverAgentReplyMessage,
      };
    }),
  );
}
