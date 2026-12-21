import { Context, Effect, Layer } from "effect";

import { AttachmentError, Unavailable } from "../errors";

export interface AttachmentObjectStream {
  readonly body: ReadableStream;
  readonly size: number;
}

function requireBucket(bucket: R2Bucket | undefined): Effect.Effect<R2Bucket, Unavailable> {
  if (bucket === undefined) {
    return Effect.fail(new Unavailable({ message: "Attachments are not configured." }));
  }
  return Effect.succeed(bucket);
}

function runR2<A>(
  bucket: R2Bucket | undefined,
  operation: string,
  execute: (r2: R2Bucket) => Promise<A>,
): Effect.Effect<A, Unavailable | AttachmentError> {
  return Effect.flatMap(requireBucket(bucket), (r2) =>
    Effect.tryPromise({
      try: () => execute(r2),
      catch: (cause) => new AttachmentError({ operation, cause }),
    }),
  );
}

export class AttachmentsStore extends Context.Service<
  AttachmentsStore,
  {
    readonly isConfigured: boolean;
    readonly createMultipartUpload: (
      key: string,
      contentType: string,
    ) => Effect.Effect<{ readonly uploadId: string }, Unavailable | AttachmentError>;
    readonly uploadPart: (input: {
      readonly key: string;
      readonly uploadId: string;
      readonly partNumber: number;
      readonly body: ReadableStream;
    }) => Effect.Effect<{ readonly etag: string }, Unavailable | AttachmentError>;
    readonly completeMultipartUpload: (input: {
      readonly key: string;
      readonly uploadId: string;
      readonly parts: readonly R2UploadedPart[];
    }) => Effect.Effect<void, Unavailable | AttachmentError>;
    readonly abortMultipartUpload: (input: {
      readonly key: string;
      readonly uploadId: string;
    }) => Effect.Effect<void, Unavailable | AttachmentError>;
    readonly head: (
      key: string,
    ) => Effect.Effect<{ readonly size: number } | null, Unavailable | AttachmentError>;
    readonly getStream: (
      key: string,
    ) => Effect.Effect<AttachmentObjectStream | null, Unavailable | AttachmentError>;
    readonly getArrayBuffer: (
      key: string,
    ) => Effect.Effect<ArrayBuffer | null, Unavailable | AttachmentError>;
    readonly put: (
      key: string,
      value: ReadableStream | ArrayBuffer | ArrayBufferView | string,
    ) => Effect.Effect<void, Unavailable | AttachmentError>;
    readonly delete: (key: string) => Effect.Effect<void, Unavailable | AttachmentError>;
  }
>()("respondkit/AttachmentsStore") {
  static layer(bucket: R2Bucket | undefined) {
    return Layer.succeed(AttachmentsStore, {
      isConfigured: bucket !== undefined,
      createMultipartUpload: (key, contentType) =>
        runR2(bucket, "r2.createMultipartUpload", async (r2) => {
          const upload = await r2.createMultipartUpload(key, {
            httpMetadata: { contentType },
          });
          return { uploadId: upload.uploadId };
        }),
      uploadPart: (input) =>
        runR2(bucket, "r2.uploadPart", async (r2) => {
          const result = await r2
            .resumeMultipartUpload(input.key, input.uploadId)
            .uploadPart(input.partNumber, input.body);
          return { etag: result.etag };
        }),
      completeMultipartUpload: (input) =>
        runR2(bucket, "r2.completeMultipartUpload", async (r2) => {
          await r2.resumeMultipartUpload(input.key, input.uploadId).complete([...input.parts]);
        }),
      abortMultipartUpload: (input) =>
        runR2(bucket, "r2.abortMultipartUpload", (r2) =>
          r2.resumeMultipartUpload(input.key, input.uploadId).abort(),
        ),
      head: (key) =>
        runR2(bucket, "r2.head", async (r2) => {
          const object = await r2.head(key);
          return object === null ? null : { size: object.size };
        }),
      getStream: (key) =>
        runR2(bucket, "r2.getStream", async (r2) => {
          const object = await r2.get(key);
          return object === null ? null : { body: object.body, size: object.size };
        }),
      getArrayBuffer: (key) =>
        runR2(bucket, "r2.getArrayBuffer", async (r2) => {
          const object = await r2.get(key);
          return object === null ? null : object.arrayBuffer();
        }),
      put: (key, value) =>
        runR2(bucket, "r2.put", async (r2) => {
          await r2.put(key, value);
        }),
      delete: (key) => runR2(bucket, "r2.delete", (r2) => r2.delete(key)),
    });
  }
}
