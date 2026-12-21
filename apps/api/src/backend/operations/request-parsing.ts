import { Effect } from "effect";
import type { z } from "zod";

import { InvalidRequest } from "../errors";

export type RequestBody = Effect.Effect<unknown, InvalidRequest>;

export function parseSchema<A>(
  schema: z.ZodType<A>,
  value: unknown,
  message = "The request payload is invalid",
): Effect.Effect<A, InvalidRequest> {
  const result = schema.safeParse(value);
  if (!result.success) {
    return Effect.fail(new InvalidRequest({ message }));
  }
  return Effect.succeed(result.data);
}

export function parseRequestJson(
  readText: () => Promise<string>,
  options?: {
    readonly maxLength?: number;
    readonly invalidMessage?: string;
    readonly tooLargeMessage?: string;
  },
): RequestBody {
  return Effect.gen(function* () {
    const text = yield* Effect.tryPromise({
      try: readText,
      catch: () =>
        new InvalidRequest({
          message: options?.invalidMessage ?? "The request body must be valid JSON",
        }),
    });
    if (options?.maxLength !== undefined && text.length > options.maxLength) {
      return yield* new InvalidRequest({
        message: options.tooLargeMessage ?? "Request is too large",
      });
    }
    return yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: () =>
        new InvalidRequest({
          message: options?.invalidMessage ?? "The request body must be valid JSON",
        }),
    });
  });
}
