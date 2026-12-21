import {
  ApiErrorResponseV1Schema,
  type ApiErrorCode,
  type ApiErrorResponseV1,
} from "@respondkit/protocol";

import type { Failure, FailureTag } from "./errors";

type ApiStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;

interface FailureAnswer {
  readonly status: ApiStatus;
  readonly code: ApiErrorCode;
  readonly retryable: boolean;
}

export const failureAnswers = {
  Unauthorized: { status: 401, code: "unauthorized", retryable: false },
  Forbidden: { status: 403, code: "forbidden", retryable: false },
  NotFound: { status: 404, code: "not_found", retryable: false },
  Conflict: { status: 409, code: "conflict", retryable: false },
  InvalidRequest: { status: 400, code: "invalid_request", retryable: false },
  RateLimited: { status: 429, code: "rate_limited", retryable: true },
  Unavailable: { status: 503, code: "unavailable", retryable: true },
  StorageError: { status: 503, code: "unavailable", retryable: true },
  AttachmentError: { status: 503, code: "unavailable", retryable: true },
  ActivityError: { status: 503, code: "unavailable", retryable: true },
  EmailError: { status: 503, code: "unavailable", retryable: true },
  Defect: { status: 500, code: "internal_error", retryable: true },
} as const satisfies Record<FailureTag, FailureAnswer>;

export function failureMessage(failure: Failure): string {
  switch (failure._tag) {
    case "StorageError":
      return "RespondKit storage is temporarily unavailable.";
    case "AttachmentError":
      return "RespondKit attachment storage is temporarily unavailable.";
    case "EmailError":
      return "RespondKit email delivery is temporarily unavailable.";
    case "Defect":
      return "RespondKit could not process the request";
    case "Unauthorized":
    case "Forbidden":
    case "NotFound":
    case "Conflict":
    case "InvalidRequest":
    case "RateLimited":
    case "Unavailable":
    case "ActivityError":
      return failure.message;
  }
}

export function failureBody(failure: Failure): ApiErrorResponseV1 {
  const answer = failureAnswers[failure._tag];
  return ApiErrorResponseV1Schema.parse({
    error: {
      code: answer.code,
      message: failureMessage(failure),
      retryable: answer.retryable,
    },
  });
}

export function corsHeaders(origin: string | undefined): Record<string, string> {
  if (origin === undefined) {
    return {};
  }
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, content-type",
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

export function applyCorsToResponse(response: Response, origin: string | undefined): Response {
  if (origin === undefined) {
    return response;
  }
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(corsHeaders(origin))) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function failureResponse(
  failure: Failure,
  options?: {
    readonly corsOrigin?: string | undefined;
    readonly cacheControl?: string | undefined;
  },
): Response {
  const answer = failureAnswers[failure._tag];
  const headers: Record<string, string> = {
    ...corsHeaders(options?.corsOrigin),
    ...(options?.cacheControl === undefined ? {} : { "cache-control": options.cacheControl }),
  };
  return Response.json(failureBody(failure), { status: answer.status, headers });
}
