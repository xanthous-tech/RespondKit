import { Schema } from "effect";

export class Unauthorized extends Schema.TaggedError<
  Unauthorized,
  { readonly brand: unique symbol }
>()("Unauthorized", {
  message: Schema.String,
}) {}

export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  "Forbidden",
  {
    message: Schema.String,
  },
) {}

export class NotFound extends Schema.TaggedError<NotFound, { readonly brand: unique symbol }>()(
  "NotFound",
  {
    message: Schema.String,
  },
) {}

export class Conflict extends Schema.TaggedError<Conflict, { readonly brand: unique symbol }>()(
  "Conflict",
  {
    message: Schema.String,
  },
) {}

export class InvalidRequest extends Schema.TaggedError<
  InvalidRequest,
  { readonly brand: unique symbol }
>()("InvalidRequest", {
  message: Schema.String,
}) {}

export class RateLimited extends Schema.TaggedError<
  RateLimited,
  { readonly brand: unique symbol }
>()("RateLimited", {
  message: Schema.String,
}) {}

export class Unavailable extends Schema.TaggedError<
  Unavailable,
  { readonly brand: unique symbol }
>()("Unavailable", {
  message: Schema.String,
}) {}

export class StorageError extends Schema.TaggedError<
  StorageError,
  { readonly brand: unique symbol }
>()("StorageError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export class AttachmentError extends Schema.TaggedError<
  AttachmentError,
  { readonly brand: unique symbol }
>()("AttachmentError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {}

export class ActivityError extends Schema.TaggedError<
  ActivityError,
  { readonly brand: unique symbol }
>()("ActivityError", {
  message: Schema.String,
}) {}

export class EmailError extends Schema.TaggedError<EmailError, { readonly brand: unique symbol }>()(
  "EmailError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class Defect extends Schema.TaggedError<Defect, { readonly brand: unique symbol }>()(
  "Defect",
  {
    cause: Schema.Defect(),
  },
) {}

export const Failure = Schema.Union([
  Unauthorized,
  Forbidden,
  NotFound,
  Conflict,
  InvalidRequest,
  RateLimited,
  Unavailable,
  StorageError,
  AttachmentError,
  ActivityError,
  EmailError,
  Defect,
]);

export type Failure = typeof Failure.Type;
export type FailureTag = Failure["_tag"];
