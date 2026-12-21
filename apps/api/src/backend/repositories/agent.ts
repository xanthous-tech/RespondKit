import type { MessageId } from "@respondkit/protocol";
import { Context, Effect, Layer } from "effect";

import type { EmailConfiguration } from "../../domain/config";
import { buildAgentReplyEnvelopeJson } from "../../domain/messages";
import { Db } from "../services/db";
import { queueReplyEmailStatements } from "./email";

export interface StoredAgentReplyRow {
  readonly message_id: MessageId;
  readonly request_json: string;
}

export interface PublishAgentReplyInput {
  readonly messageId: MessageId;
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly threadId: string;
  readonly idempotencyKey: string;
  readonly canonicalRequest: string;
  readonly authorName: string;
  readonly text: string;
  readonly nowMs: number;
  readonly email: EmailConfiguration | null;
}

export class AgentRepo extends Context.Service<AgentRepo>()("respondkit/AgentRepo", {
  make: Effect.gen(function* () {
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

    const publishAgentReply = Effect.fn("AgentRepo.publishAgentReply")(function* (
      input: PublishAgentReplyInput,
    ) {
      const scope = [input.messageId, input.workspaceId, input.inboxId, input.threadId];
      const [insertedReply] = yield* db.rawBatch("agent.publishAgentReply", [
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
            buildAgentReplyEnvelopeJson(input),
            input.nowMs,
            input.threadId,
            input.workspaceId,
            input.inboxId,
          ],
        },
        {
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
             'operator_to_customer','[]','agent',?5,
             ?6,NULL,'off','off',
             ?6,NULL,?6,
             ?7,1,'succeeded','available',
             'not_applicable','not_applicable',?7,?7
           FROM agent_reply r
           JOIN thread t ON t.id=r.thread_id AND t.workspace_id=r.workspace_id AND t.inbox_id=r.inbox_id
           WHERE r.message_id=?1 AND r.workspace_id=?2 AND r.inbox_id=?3 AND r.thread_id=?4 AND t.status='open'
           ON CONFLICT DO NOTHING`,
          params: [...scope, input.authorName, input.text, input.nowMs],
        },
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
             updated_at = ?5
           WHERE id=?1 AND workspace_id=?2 AND inbox_id=?3 AND thread_id=?4
             AND original_text=?6
             AND customer_availability <> 'available'
             AND EXISTS (SELECT 1 FROM thread t WHERE t.id=?4 AND t.status='open')`,
          params: [...scope, input.nowMs, input.text],
        },
        {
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
          params: scope,
        },
        ...(input.email === null
          ? []
          : queueReplyEmailStatements(input.messageId, input.email, input.nowMs)),
      ]);
      return { created: (insertedReply?.results.length ?? 0) > 0 };
    });

    return { incrementRateLimit, findAgentReply, publishAgentReply };
  }),
}) {
  static readonly layer = Layer.effect(AgentRepo, AgentRepo.make);
}
