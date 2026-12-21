import { Data } from "effect";

export class Unauthorized extends Data.TaggedError("Unauthorized")<{
  readonly message: string;
}> {}

export class Forbidden extends Data.TaggedError("Forbidden")<{
  readonly message: string;
}> {}

export class NotFound extends Data.TaggedError("NotFound")<{
  readonly message: string;
}> {}

export class Conflict extends Data.TaggedError("Conflict")<{
  readonly message: string;
}> {}

export class InvalidRequest extends Data.TaggedError("InvalidRequest")<{
  readonly message: string;
}> {}

export class RateLimited extends Data.TaggedError("RateLimited")<{
  readonly message: string;
}> {}

export class Unavailable extends Data.TaggedError("Unavailable")<{
  readonly message: string;
}> {}

export class StorageError extends Data.TaggedError("StorageError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export class AttachmentError extends Data.TaggedError("AttachmentError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export class ActivityError extends Data.TaggedError("ActivityError")<{
  readonly message: string;
}> {}

export class EmailError extends Data.TaggedError("EmailError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export class Defect extends Data.TaggedError("Defect")<{
  readonly cause: unknown;
}> {}

export type Failure =
  | Unauthorized
  | Forbidden
  | NotFound
  | Conflict
  | InvalidRequest
  | RateLimited
  | Unavailable
  | StorageError
  | AttachmentError
  | ActivityError
  | EmailError
  | Defect;

export type FailureTag = Failure["_tag"];
