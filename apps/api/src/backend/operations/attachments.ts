import {
  AttachmentIdSchema,
  CreateUploadRequestSchema,
  type AttachmentV1,
} from "@respondkit/protocol";
import { Effect } from "effect";
import { z } from "zod";

import {
  attachmentObjectKey,
  buildPublicFileHeaders,
  calculateAttachmentPartSize,
  expectedAttachmentPartLength,
  hasAllAttachmentParts,
  type AttachmentScope,
} from "../../domain/attachments";
import { randomHexToken } from "../../domain/crypto";
import { deriveAttachmentId } from "../../domain/identity";
import { Conflict, InvalidRequest, NotFound } from "../errors";
import { AttachmentsRepo, type AttachmentRow } from "../repositories/attachments";
import { AttachmentsStore } from "../services/attachments-store";
import { authenticateCustomer, type CustomerAuthHeaders } from "./customer-auth";
import { parseSchema, type RequestBody } from "./request-parsing";

const partNumberSchema = z.coerce.number().int().min(1).max(10_000);
const downloadTokenSchema = z.string().regex(/^[a-f0-9]{64}$/);

function toAttachmentV1(row: AttachmentRow): AttachmentV1 {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    size: row.size,
    downloadUrl: row.download_url,
  };
}

const requireOwnedAttachment = Effect.fn("requireOwnedAttachment")(function* (
  scope: AttachmentScope,
  rawId: string,
) {
  const id = yield* parseSchema(AttachmentIdSchema, rawId);
  const repo = yield* AttachmentsRepo;
  const row = yield* repo.findOwned(scope, id);
  if (row === null) {
    return yield* new NotFound({ message: "Upload not found." });
  }
  return row;
});

const finalizeUploadObject = Effect.fn("finalizeUploadObject")(function* (row: AttachmentRow) {
  const store = yield* AttachmentsStore;
  if (row.size === 0) {
    yield* store.put(row.object_key, new Uint8Array());
    yield* store.abortMultipartUpload({ key: row.object_key, uploadId: row.upload_id });
    return;
  }
  const repo = yield* AttachmentsRepo;
  const parts = yield* repo.listParts(row.id);
  if (!hasAllAttachmentParts(parts, row.size, row.part_size)) {
    return yield* new Conflict({ message: "Some upload parts are missing." });
  }
  yield* store.completeMultipartUpload({
    key: row.object_key,
    uploadId: row.upload_id,
    parts,
  });
});

export const createAttachmentUpload = Effect.fn("createAttachmentUpload")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly body: RequestBody;
  readonly requestUrl: string;
}) {
  const { claims: scope } = yield* authenticateCustomer(input.headers);
  const request = yield* parseSchema(CreateUploadRequestSchema, yield* input.body);
  const id = yield* Effect.promise(() =>
    deriveAttachmentId({
      workspaceId: scope.workspaceId,
      inboxId: scope.inboxId,
      visitorId: scope.visitorId,
      clientUploadId: request.clientUploadId,
    }),
  );

  const repo = yield* AttachmentsRepo;
  const store = yield* AttachmentsStore;
  let row = yield* repo.findById(id);
  if (row === null) {
    const key = attachmentObjectKey(scope, id);
    const token = randomHexToken(2);
    const upload = yield* store.createMultipartUpload(key, "application/octet-stream");
    const partSize = calculateAttachmentPartSize(request.size);
    const downloadUrl = new URL(`/v1/files/${token}`, input.requestUrl).toString();
    yield* repo.insertPending({
      id,
      scope,
      objectKey: key,
      downloadToken: token,
      downloadUrl,
      name: request.name,
      contentType: request.contentType,
      size: request.size,
      uploadId: upload.uploadId,
      partSize,
    });
    row = yield* requireOwnedAttachment(scope, id);
    if (row.upload_id !== upload.uploadId) {
      yield* store.abortMultipartUpload({ key, uploadId: upload.uploadId });
    }
  }

  if (
    row.name !== request.name ||
    row.size !== request.size ||
    row.content_type !== request.contentType
  ) {
    return yield* new Conflict({ message: "This upload ID already belongs to another file." });
  }
  if (row.status === "aborted") {
    return yield* new Conflict({ message: "This upload was cancelled." });
  }

  return {
    id,
    partSize: row.part_size,
    ...(row.status === "ready" ? { completed: toAttachmentV1(row) } : {}),
  };
});

export const uploadAttachmentPart = Effect.fn("uploadAttachmentPart")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly id: string;
  readonly rawPart: string;
  readonly contentLengthHeader: string | undefined;
  readonly body: ReadableStream | null;
}) {
  const { claims: scope } = yield* authenticateCustomer(input.headers);
  const row = yield* requireOwnedAttachment(scope, input.id);
  const partNumber = yield* parseSchema(partNumberSchema, input.rawPart);
  if (row.status !== "uploading") {
    return yield* new Conflict({ message: "Upload is not writable." });
  }
  const expected = expectedAttachmentPartLength(row.size, row.part_size, partNumber);
  if (expected <= 0 || Number(input.contentLengthHeader) !== expected || input.body === null) {
    return yield* new InvalidRequest({
      message: "The upload part length does not match the file.",
    });
  }
  const store = yield* AttachmentsStore;
  const uploaded = yield* store.uploadPart({
    key: row.object_key,
    uploadId: row.upload_id,
    partNumber,
    body: input.body,
  });
  const repo = yield* AttachmentsRepo;
  yield* repo.upsertPart(row.id, partNumber, uploaded.etag);
  return { ok: true as const };
});

export const completeAttachmentUpload = Effect.fn("completeAttachmentUpload")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly id: string;
}) {
  const { claims: scope } = yield* authenticateCustomer(input.headers);
  const row = yield* requireOwnedAttachment(scope, input.id);
  if (row.status === "aborted") {
    return yield* new Conflict({ message: "Upload was cancelled." });
  }
  const store = yield* AttachmentsStore;
  if (row.status !== "ready") {
    let head = yield* store.head(row.object_key);
    if (head === null) {
      yield* finalizeUploadObject(row);
      head = yield* store.head(row.object_key);
    }
    if (head?.size !== row.size) {
      return yield* new Conflict({ message: "Uploaded size does not match the file." });
    }
    const repo = yield* AttachmentsRepo;
    yield* repo.markReady(row.id);
  }
  return toAttachmentV1(row);
});

export const abortAttachmentUpload = Effect.fn("abortAttachmentUpload")(function* (input: {
  readonly headers: CustomerAuthHeaders;
  readonly id: string;
}) {
  const { claims: scope } = yield* authenticateCustomer(input.headers);
  const row = yield* requireOwnedAttachment(scope, input.id);
  if (row.status === "uploading") {
    const store = yield* AttachmentsStore;
    yield* store.abortMultipartUpload({ key: row.object_key, uploadId: row.upload_id });
    const repo = yield* AttachmentsRepo;
    yield* repo.markAborted(row.id);
  }
  return { ok: true as const };
});

export const downloadPublicFile = Effect.fn("downloadPublicFile")(function* (rawToken: string) {
  const token = yield* parseSchema(downloadTokenSchema, rawToken);
  const repo = yield* AttachmentsRepo;
  const row = yield* repo.findDownloadableByToken(token);
  if (row === null) {
    return yield* new NotFound({ message: "File not found." });
  }
  const store = yield* AttachmentsStore;
  const object = yield* store.getStream(row.object_key);
  if (object === null) {
    return yield* new NotFound({ message: "File not found." });
  }
  return {
    body: object.body,
    headers: buildPublicFileHeaders(object.size, row.name),
  };
});

export const claimAttachments = Effect.fn("claimAttachments")(function* (
  scope: AttachmentScope,
  ids: readonly string[],
  messageId: string,
) {
  if (ids.length === 0) {
    return [] as AttachmentV1[];
  }
  if (new Set(ids).size !== ids.length) {
    return yield* new InvalidRequest({ message: "Duplicate attachment IDs." });
  }
  const rows: AttachmentRow[] = [];
  for (const id of ids) {
    rows.push(yield* requireOwnedAttachment(scope, id));
  }
  if (
    rows.some(
      (row) => row.status !== "ready" || (row.message_id !== null && row.message_id !== messageId),
    )
  ) {
    return yield* new Conflict({
      message: "An attachment is unfinished or belongs to another message.",
    });
  }
  const repo = yield* AttachmentsRepo;
  const claimed = yield* repo.claimForMessage(
    rows.map((row) => row.id),
    messageId,
  );
  const claimedIds = new Set(claimed);
  if (rows.some((row) => !claimedIds.has(row.id))) {
    return yield* new Conflict({ message: "An attachment was claimed by another message." });
  }
  return rows.map(toAttachmentV1);
});
