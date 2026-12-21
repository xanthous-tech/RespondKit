import { Context, Effect, Layer } from "effect";

import type { AttachmentScope } from "../../domain/attachments";
import type { StorageError } from "../errors";
import { Db } from "../services/db";

export interface AttachmentRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly inbox_id: string;
  readonly visitor_id: string;
  readonly object_key: string;
  readonly download_token: string;
  readonly download_url: string;
  readonly name: string;
  readonly content_type: string;
  readonly size: number;
  readonly upload_id: string;
  readonly part_size: number;
  readonly status: string;
  readonly message_id: string | null;
}

export interface AgentAttachmentRow {
  readonly object_key: string;
  readonly name: string;
  readonly content_type: string;
  readonly size: number;
}

export class AttachmentsRepo extends Context.Service<
  AttachmentsRepo,
  {
    readonly findById: (id: string) => Effect.Effect<AttachmentRow | null, StorageError>;
    readonly findOwned: (
      scope: AttachmentScope,
      id: string,
    ) => Effect.Effect<AttachmentRow | null, StorageError>;
    readonly insertPending: (input: {
      readonly id: string;
      readonly scope: AttachmentScope;
      readonly objectKey: string;
      readonly downloadToken: string;
      readonly downloadUrl: string;
      readonly name: string;
      readonly contentType: string;
      readonly size: number;
      readonly uploadId: string;
      readonly partSize: number;
    }) => Effect.Effect<void, StorageError>;
    readonly upsertPart: (
      attachmentId: string,
      partNumber: number,
      etag: string,
    ) => Effect.Effect<void, StorageError>;
    readonly listParts: (
      attachmentId: string,
    ) => Effect.Effect<readonly R2UploadedPart[], StorageError>;
    readonly markReady: (attachmentId: string) => Effect.Effect<void, StorageError>;
    readonly markAborted: (attachmentId: string) => Effect.Effect<void, StorageError>;
    readonly findDownloadableByToken: (
      token: string,
    ) => Effect.Effect<AttachmentRow | null, StorageError>;
    readonly findAgentThreadAttachment: (input: {
      readonly attachmentId: string;
      readonly inboxId: string;
      readonly workspaceId: string;
      readonly threadId: string;
    }) => Effect.Effect<AgentAttachmentRow | null, StorageError>;
    readonly claimForMessage: (
      ids: readonly string[],
      messageId: string,
    ) => Effect.Effect<readonly string[], StorageError>;
    readonly insertEmailAttachment: (input: {
      readonly id: string;
      readonly scope: AttachmentScope;
      readonly objectKey: string;
      readonly downloadToken: string;
      readonly downloadUrl: string;
      readonly name: string;
      readonly contentType: string;
      readonly size: number;
      readonly messageId: string;
    }) => Effect.Effect<
      { readonly status: string; readonly download_url: string } | null,
      StorageError
    >;
    readonly markEmailAttachmentReady: (id: string) => Effect.Effect<void, StorageError>;
  }
>()("respondkit/AttachmentsRepo") {
  static layer = Layer.effect(
    AttachmentsRepo,
    Effect.gen(function* () {
      const db = yield* Db;

      const findById = Effect.fn("AttachmentsRepo.findById")(function* (id: string) {
        return yield* db.rawFirst<AttachmentRow>("attachments.findById", {
          sql: "SELECT * FROM attachment WHERE id=?",
          params: [id],
        });
      });

      const findOwned = Effect.fn("AttachmentsRepo.findOwned")(function* (
        scope: AttachmentScope,
        id: string,
      ) {
        return yield* db.rawFirst<AttachmentRow>("attachments.findOwned", {
          sql: "SELECT * FROM attachment WHERE id=? AND workspace_id=? AND inbox_id=? AND visitor_id=?",
          params: [id, scope.workspaceId, scope.inboxId, scope.visitorId],
        });
      });

      const insertPending = Effect.fn("AttachmentsRepo.insertPending")(function* (input: {
        readonly id: string;
        readonly scope: AttachmentScope;
        readonly objectKey: string;
        readonly downloadToken: string;
        readonly downloadUrl: string;
        readonly name: string;
        readonly contentType: string;
        readonly size: number;
        readonly uploadId: string;
        readonly partSize: number;
      }) {
        yield* db.rawRun("attachments.insertPending", {
          sql: `INSERT OR IGNORE INTO attachment
            (id,workspace_id,inbox_id,visitor_id,object_key,download_token,download_url,name,content_type,size,upload_id,part_size)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          params: [
            input.id,
            input.scope.workspaceId,
            input.scope.inboxId,
            input.scope.visitorId,
            input.objectKey,
            input.downloadToken,
            input.downloadUrl,
            input.name,
            input.contentType,
            input.size,
            input.uploadId,
            input.partSize,
          ],
        });
      });

      const upsertPart = Effect.fn("AttachmentsRepo.upsertPart")(function* (
        attachmentId: string,
        partNumber: number,
        etag: string,
      ) {
        yield* db.rawRun("attachments.upsertPart", {
          sql: "INSERT INTO attachment_part (attachment_id,part_number,etag) VALUES (?,?,?) ON CONFLICT(attachment_id,part_number) DO UPDATE SET etag=excluded.etag",
          params: [attachmentId, partNumber, etag],
        });
      });

      const listParts = Effect.fn("AttachmentsRepo.listParts")(function* (attachmentId: string) {
        return yield* db.rawAll<R2UploadedPart>("attachments.listParts", {
          sql: "SELECT part_number AS partNumber,etag FROM attachment_part WHERE attachment_id=? ORDER BY part_number",
          params: [attachmentId],
        });
      });

      const markReady = Effect.fn("AttachmentsRepo.markReady")(function* (attachmentId: string) {
        yield* db.rawRun("attachments.markReady", {
          sql: "UPDATE attachment SET status='ready' WHERE id=? AND status='uploading'",
          params: [attachmentId],
        });
      });

      const markAborted = Effect.fn("AttachmentsRepo.markAborted")(function* (
        attachmentId: string,
      ) {
        yield* db.rawRun("attachments.markAborted", {
          sql: "UPDATE attachment SET status='aborted' WHERE id=? AND status='uploading'",
          params: [attachmentId],
        });
      });

      const findDownloadableByToken = Effect.fn("AttachmentsRepo.findDownloadableByToken")(
        function* (token: string) {
          return yield* db.rawFirst<AttachmentRow>("attachments.findDownloadableByToken", {
            sql: "SELECT * FROM attachment WHERE download_token=? AND status='ready' AND message_id IS NOT NULL",
            params: [token],
          });
        },
      );

      const findAgentThreadAttachment = Effect.fn("AttachmentsRepo.findAgentThreadAttachment")(
        function* (input: {
          readonly attachmentId: string;
          readonly inboxId: string;
          readonly workspaceId: string;
          readonly threadId: string;
        }) {
          return yield* db.rawFirst<AgentAttachmentRow>("attachments.findAgentThreadAttachment", {
            sql: `SELECT a.object_key,a.name,a.content_type,a.size FROM attachment a JOIN message m ON m.id=a.message_id
             WHERE a.id=? AND a.inbox_id=? AND a.workspace_id=? AND a.status='ready' AND m.thread_id=? AND m.inbox_id=?`,
            params: [
              input.attachmentId,
              input.inboxId,
              input.workspaceId,
              input.threadId,
              input.inboxId,
            ],
          });
        },
      );

      const claimForMessage = Effect.fn("AttachmentsRepo.claimForMessage")(function* (
        ids: readonly string[],
        messageId: string,
      ) {
        yield* db.rawBatch(
          "attachments.claimForMessage",
          ids.map((id) => ({
            sql: "UPDATE attachment SET message_id=? WHERE id=? AND status='ready' AND (message_id IS NULL OR message_id=?)",
            params: [messageId, id, messageId],
          })),
        );
        const claimed = yield* db.rawAll<{ readonly id: string }>(
          "attachments.listClaimedForMessage",
          {
            sql: "SELECT id FROM attachment WHERE message_id=?",
            params: [messageId],
          },
        );
        return claimed.map((row) => row.id);
      });

      const insertEmailAttachment = Effect.fn("AttachmentsRepo.insertEmailAttachment")(
        function* (input: {
          readonly id: string;
          readonly scope: AttachmentScope;
          readonly objectKey: string;
          readonly downloadToken: string;
          readonly downloadUrl: string;
          readonly name: string;
          readonly contentType: string;
          readonly size: number;
          readonly messageId: string;
        }) {
          yield* db.rawRun("attachments.insertEmailAttachment", {
            sql: `INSERT OR IGNORE INTO attachment
            (id,workspace_id,inbox_id,visitor_id,object_key,download_token,download_url,name,content_type,size,upload_id,part_size,message_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,'',1,?)`,
            params: [
              input.id,
              input.scope.workspaceId,
              input.scope.inboxId,
              input.scope.visitorId,
              input.objectKey,
              input.downloadToken,
              input.downloadUrl,
              input.name,
              input.contentType,
              input.size,
              input.messageId,
            ],
          });
          return yield* db.rawFirst<{ readonly status: string; readonly download_url: string }>(
            "attachments.findEmailAttachment",
            {
              sql: "SELECT status,download_url FROM attachment WHERE id=? AND message_id=?",
              params: [input.id, input.messageId],
            },
          );
        },
      );

      const markEmailAttachmentReady = Effect.fn("AttachmentsRepo.markEmailAttachmentReady")(
        function* (id: string) {
          yield* db.rawRun("attachments.markEmailAttachmentReady", {
            sql: "UPDATE attachment SET status='ready' WHERE id=?",
            params: [id],
          });
        },
      );

      return {
        findById,
        findOwned,
        insertPending,
        upsertPart,
        listParts,
        markReady,
        markAborted,
        findDownloadableByToken,
        findAgentThreadAttachment,
        claimForMessage,
        insertEmailAttachment,
        markEmailAttachmentReady,
      };
    }),
  );
}
