import { Context, Effect, Layer } from "effect";

import type { StorageError } from "../errors";
import { Db } from "../services/db";

export interface PublishedReplyEmailRow {
  readonly thread_id: string;
  readonly inbox_id: string;
  readonly body: string;
  readonly email: string | null;
  readonly cursor: number;
  readonly event_at: number;
  readonly customer_read_cursor: number;
}

export interface DueEmailGroupRow {
  readonly route_token: string;
  readonly sender: string;
  readonly reply_to: string;
  readonly subject: string;
  readonly recipient: string;
  readonly inbox_id: string;
}

export interface CustomerEmailRouteRow {
  readonly recipient: string;
  readonly thread_id: string;
  readonly workspace_id: string;
  readonly inbox_id: string;
  readonly visitor_id: string;
  readonly status: string;
  readonly current_email: string | null;
}

export interface EmailSourceRow {
  readonly message_id: string;
  readonly raw_key: string;
  readonly html_key: string | null;
  readonly download_token: string;
}

export class EmailRepo extends Context.Service<
  EmailRepo,
  {
    readonly findPublishedReplyForEmail: (
      messageId: string,
    ) => Effect.Effect<PublishedReplyEmailRow | null, StorageError>;
    readonly ensureThreadEmailRoute: (
      threadId: string,
      recipient: string,
      candidateToken: string,
    ) => Effect.Effect<string | null, StorageError>;
    readonly insertEmailDelivery: (input: {
      readonly messageId: string;
      readonly routeToken: string;
      readonly sender: string;
      readonly replyTo: string;
      readonly subject: string;
      readonly body: string;
      readonly updatedAtMs: number;
      readonly dueAtMs: number;
      readonly transcriptCursor: number;
      readonly threadId: string;
    }) => Effect.Effect<void, StorageError>;
    readonly markStaleSendingUnknown: (cutoffMs: number) => Effect.Effect<void, StorageError>;
    readonly listDueEmailGroups: (
      nowMs: number,
    ) => Effect.Effect<readonly DueEmailGroupRow[], StorageError>;
    readonly claimDueGroupForSending: (input: {
      readonly batchId: string;
      readonly nowMs: number;
      readonly routeToken: string;
      readonly sender: string;
      readonly replyTo: string;
      readonly subject: string;
    }) => Effect.Effect<void, StorageError>;
    readonly cancelStaleBatchItems: (
      batchId: string,
      nowMs: number,
    ) => Effect.Effect<void, StorageError>;
    readonly listRemainingSendingItems: (
      batchId: string,
    ) => Effect.Effect<
      readonly { readonly body: string; readonly attachments: string | null }[],
      StorageError
    >;
    readonly markBatchSent: (
      batchId: string,
      providerId: string,
      nowMs: number,
    ) => Effect.Effect<void, StorageError>;
    readonly markBatchUnknown: (
      batchId: string,
      nowMs: number,
    ) => Effect.Effect<void, StorageError>;
    readonly findCustomerEmailRoute: (
      token: string,
    ) => Effect.Effect<CustomerEmailRouteRow | null, StorageError>;
    readonly findEmailSourceByMessageId: (
      messageId: string,
    ) => Effect.Effect<EmailSourceRow | null, StorageError>;
    readonly insertEmailSource: (input: {
      readonly messageId: string;
      readonly rawKey: string;
      readonly downloadToken: string;
      readonly createdAtMs: number;
    }) => Effect.Effect<void, StorageError>;
    readonly updateEmailSourceHtmlKey: (
      messageId: string,
      htmlKey: string,
    ) => Effect.Effect<void, StorageError>;
    readonly findEmailSourceByDownloadToken: (
      token: string,
    ) => Effect.Effect<EmailSourceRow | null, StorageError>;
  }
>()("respondkit/EmailRepo") {
  static layer = Layer.effect(
    EmailRepo,
    Effect.gen(function* () {
      const db = yield* Db;

      const findPublishedReplyForEmail = Effect.fn("EmailRepo.findPublishedReplyForEmail")(
        function* (messageId: string) {
          return yield* db.rawFirst<PublishedReplyEmailRow>("email.findPublishedReplyForEmail", {
            sql: `SELECT m.thread_id, m.inbox_id, m.customer_visible_text AS body,
              v.email, e.row_id AS cursor, e.event_at, t.customer_read_cursor FROM message m
              JOIN thread t ON t.id=m.thread_id JOIN visitor v ON v.id=t.visitor_id
              JOIN customer_transcript_entry e ON e.message_id=m.id AND e.event_kind='available'
                AND e.processing_generation=m.processing_generation
              WHERE m.id=? AND m.direction='operator_to_customer' AND m.customer_availability='available'`,
            params: [messageId],
          });
        },
      );

      const ensureThreadEmailRoute = Effect.fn("EmailRepo.ensureThreadEmailRoute")(function* (
        threadId: string,
        recipient: string,
        candidateToken: string,
      ) {
        yield* db.rawRun("email.insertThreadEmailRoute", {
          sql: "INSERT OR IGNORE INTO thread_email_route (token, thread_id, recipient) VALUES (?, ?, ?)",
          params: [candidateToken, threadId, recipient],
        });
        const route = yield* db.rawFirst<{ readonly token: string }>("email.findThreadEmailRoute", {
          sql: "SELECT token FROM thread_email_route WHERE thread_id=? AND recipient=?",
          params: [threadId, recipient],
        });
        return route?.token ?? null;
      });

      const insertEmailDelivery = Effect.fn("EmailRepo.insertEmailDelivery")(function* (input: {
        readonly messageId: string;
        readonly routeToken: string;
        readonly sender: string;
        readonly replyTo: string;
        readonly subject: string;
        readonly body: string;
        readonly updatedAtMs: number;
        readonly dueAtMs: number;
        readonly transcriptCursor: number;
        readonly threadId: string;
      }) {
        yield* db.rawRun("email.insertEmailDelivery", {
          sql: `INSERT OR IGNORE INTO email_delivery
            (message_id,route_token,sender,reply_to,subject,body,updated_at,due_at,transcript_cursor,status)
            SELECT ?,?,?,?,?,?,?,?,?, CASE WHEN customer_read_cursor >= ? THEN 'cancelled' ELSE 'pending' END
            FROM thread WHERE id=?`,
          params: [
            input.messageId,
            input.routeToken,
            input.sender,
            input.replyTo,
            input.subject,
            input.body,
            input.updatedAtMs,
            input.dueAtMs,
            input.transcriptCursor,
            input.transcriptCursor,
            input.threadId,
          ],
        });
      });

      const markStaleSendingUnknown = Effect.fn("EmailRepo.markStaleSendingUnknown")(function* (
        cutoffMs: number,
      ) {
        yield* db.rawRun("email.markStaleSendingUnknown", {
          sql: "UPDATE email_delivery SET status='unknown' WHERE status='sending' AND updated_at < ?",
          params: [cutoffMs],
        });
      });

      const listDueEmailGroups = Effect.fn("EmailRepo.listDueEmailGroups")(function* (
        nowMs: number,
      ) {
        return yield* db.rawAll<DueEmailGroupRow>("email.listDueEmailGroups", {
          sql: `SELECT d.route_token,d.sender,d.reply_to,d.subject,r.recipient,t.inbox_id
            FROM email_delivery d JOIN thread_email_route r ON r.token=d.route_token JOIN thread t ON t.id=r.thread_id
            JOIN inbox i ON i.id=t.inbox_id
            WHERE d.status='pending' AND d.due_at<=? AND i.email_config IS NOT NULL AND i.status='active'
            GROUP BY d.route_token,d.sender,d.reply_to,d.subject ORDER BY min(d.due_at) LIMIT 25`,
          params: [nowMs],
        });
      });

      const claimDueGroupForSending = Effect.fn("EmailRepo.claimDueGroupForSending")(
        function* (input: {
          readonly batchId: string;
          readonly nowMs: number;
          readonly routeToken: string;
          readonly sender: string;
          readonly replyTo: string;
          readonly subject: string;
        }) {
          yield* db.rawRun("email.claimDueGroupForSending", {
            sql: `UPDATE email_delivery SET status='sending',batch_id=?,updated_at=?
            WHERE status='pending' AND route_token=? AND sender=? AND reply_to=? AND subject=? AND due_at<=?`,
            params: [
              input.batchId,
              input.nowMs,
              input.routeToken,
              input.sender,
              input.replyTo,
              input.subject,
              input.nowMs,
            ],
          });
        },
      );

      const cancelStaleBatchItems = Effect.fn("EmailRepo.cancelStaleBatchItems")(function* (
        batchId: string,
        nowMs: number,
      ) {
        yield* db.rawRun("email.cancelStaleBatchItems", {
          sql: `UPDATE email_delivery SET status='cancelled',updated_at=? WHERE batch_id=?
            AND EXISTS (SELECT 1 FROM thread_email_route r JOIN thread t ON t.id=r.thread_id
              JOIN visitor v ON v.id=t.visitor_id JOIN message m ON m.id=email_delivery.message_id
              WHERE r.token=email_delivery.route_token AND (t.customer_read_cursor>=email_delivery.transcript_cursor
                OR lower(coalesce(v.email,''))<>r.recipient OR m.customer_availability<>'available'))`,
          params: [nowMs, batchId],
        });
      });

      const listRemainingSendingItems = Effect.fn("EmailRepo.listRemainingSendingItems")(function* (
        batchId: string,
      ) {
        return yield* db.rawAll<{ readonly body: string; readonly attachments: string | null }>(
          "email.listRemainingSendingItems",
          {
            sql: `SELECT d.body,m.attachments FROM email_delivery d LEFT JOIN message m ON m.id=d.message_id
                WHERE d.batch_id=? AND d.status='sending' ORDER BY d.transcript_cursor`,
            params: [batchId],
          },
        );
      });

      const markBatchSent = Effect.fn("EmailRepo.markBatchSent")(function* (
        batchId: string,
        providerId: string,
        nowMs: number,
      ) {
        yield* db.rawRun("email.markBatchSent", {
          sql: "UPDATE email_delivery SET status='sent',provider_id=?,updated_at=? WHERE batch_id=? AND status='sending'",
          params: [providerId, nowMs, batchId],
        });
      });

      const markBatchUnknown = Effect.fn("EmailRepo.markBatchUnknown")(function* (
        batchId: string,
        nowMs: number,
      ) {
        yield* db.rawRun("email.markBatchUnknown", {
          sql: "UPDATE email_delivery SET status='unknown',updated_at=? WHERE batch_id=? AND status='sending'",
          params: [nowMs, batchId],
        });
      });

      const findCustomerEmailRoute = Effect.fn("EmailRepo.findCustomerEmailRoute")(function* (
        token: string,
      ) {
        return yield* db.rawFirst<CustomerEmailRouteRow>("email.findCustomerEmailRoute", {
          sql: `SELECT r.recipient, t.id AS thread_id, t.workspace_id, t.inbox_id, t.visitor_id, t.status, v.email AS current_email
            FROM thread_email_route r
            JOIN thread t ON t.id = r.thread_id
            JOIN visitor v ON v.id = t.visitor_id
            WHERE r.token = ?`,
          params: [token],
        });
      });

      const findEmailSourceByMessageId = Effect.fn("EmailRepo.findEmailSourceByMessageId")(
        function* (messageId: string) {
          return yield* db.rawFirst<EmailSourceRow>("email.findEmailSourceByMessageId", {
            sql: "SELECT * FROM email_source WHERE message_id=?",
            params: [messageId],
          });
        },
      );

      const insertEmailSource = Effect.fn("EmailRepo.insertEmailSource")(function* (input: {
        readonly messageId: string;
        readonly rawKey: string;
        readonly downloadToken: string;
        readonly createdAtMs: number;
      }) {
        yield* db.rawRun("email.insertEmailSource", {
          sql: "INSERT OR IGNORE INTO email_source (message_id,raw_key,download_token,created_at) VALUES (?,?,?,?)",
          params: [input.messageId, input.rawKey, input.downloadToken, input.createdAtMs],
        });
      });

      const updateEmailSourceHtmlKey = Effect.fn("EmailRepo.updateEmailSourceHtmlKey")(function* (
        messageId: string,
        htmlKey: string,
      ) {
        yield* db.rawRun("email.updateEmailSourceHtmlKey", {
          sql: "UPDATE email_source SET html_key=? WHERE message_id=?",
          params: [htmlKey, messageId],
        });
      });

      const findEmailSourceByDownloadToken = Effect.fn("EmailRepo.findEmailSourceByDownloadToken")(
        function* (token: string) {
          return yield* db.rawFirst<EmailSourceRow>("email.findEmailSourceByDownloadToken", {
            sql: "SELECT * FROM email_source WHERE download_token=?",
            params: [token],
          });
        },
      );

      return {
        findPublishedReplyForEmail,
        ensureThreadEmailRoute,
        insertEmailDelivery,
        markStaleSendingUnknown,
        listDueEmailGroups,
        claimDueGroupForSending,
        cancelStaleBatchItems,
        listRemainingSendingItems,
        markBatchSent,
        markBatchUnknown,
        findCustomerEmailRoute,
        findEmailSourceByMessageId,
        insertEmailSource,
        updateEmailSourceHtmlKey,
        findEmailSourceByDownloadToken,
      };
    }),
  );
}
