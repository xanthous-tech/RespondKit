import { Context, Effect, Layer } from "effect";

import {
  activityHttpErrorMessage,
  formatPosthogUtc,
  parseActivityResponseBody,
  validateActivityWindow,
  type ActivityConnection,
  type ActivityResult,
  type FetchActivityOptions,
} from "../../domain/activity";
import { ActivityError } from "../errors";

export interface FetchActivityRequest {
  readonly connection: ActivityConnection;
  readonly apiKey: string;
  readonly distinctId: string;
  readonly options: FetchActivityOptions;
  readonly end: number;
}

function isTimeoutError(timeout: AbortSignal, error: unknown): boolean {
  return timeout.aborted || (error instanceof DOMException && error.name === "TimeoutError");
}

function requestActivity(
  fetcher: typeof fetch,
  input: FetchActivityRequest,
  bounds: { readonly start: number; readonly end: number },
  timeout: AbortSignal,
): Promise<Response> {
  return fetcher(
    `${input.connection.host}/api/projects/${input.connection.projectId}/endpoints/${input.connection.endpoint}/run/`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${input.apiKey}`,
        "content-type": "application/json",
      },
      redirect: "manual",
      signal: timeout,
      body: JSON.stringify({
        version: input.connection.version,
        refresh: "force",
        variables: {
          respondkit_distinct_id: input.distinctId,
          respondkit_start_time: formatPosthogUtc(bounds.start),
          respondkit_end_time: formatPosthogUtc(bounds.end),
          respondkit_event_kind: input.options.activityKind,
          respondkit_row_limit: input.options.count + 1,
        },
      }),
    },
  );
}

function logActivityWarning(isTimeout: boolean): void {
  console.warn("posthog_activity_request_failed", {
    reason: isTimeout ? "timeout" : "request_failed",
  });
}

export class ActivityClient extends Context.Service<
  ActivityClient,
  {
    readonly fetchActivity: (
      input: FetchActivityRequest,
    ) => Effect.Effect<ActivityResult, ActivityError>;
  }
>()("respondkit/ActivityClient") {
  static layer(fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
    const fetchActivity = Effect.fn("ActivityClient.fetchActivity")(function* (
      input: FetchActivityRequest,
    ) {
      const bounds = validateActivityWindow(input.distinctId, input.options, input.end);
      if (!bounds.ok) {
        return yield* new ActivityError({ message: bounds.message });
      }
      const timeout = AbortSignal.timeout(12_000);
      const response = yield* Effect.tryPromise({
        try: () => requestActivity(fetcher, input, bounds, timeout),
        catch: (error) => {
          const timedOut = isTimeoutError(timeout, error);
          logActivityWarning(timedOut);
          return new ActivityError({
            message: timedOut
              ? "PostHog did not respond in time. Retry the request."
              : "The server could not send the PostHog request. Retry or ask the server administrator to check the connection.",
          });
        },
      });
      if (!response.ok) {
        return yield* new ActivityError({ message: activityHttpErrorMessage(response.status) });
      }
      const bodyText = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (error) =>
          new ActivityError({
            message: isTimeoutError(timeout, error)
              ? "PostHog did not respond in time. Retry the request."
              : "PostHog returned unexpected activity data. Check the endpoint configuration.",
          }),
      });
      const parsed = parseActivityResponseBody(bodyText, input.connection.version, {
        distinctId: input.distinctId,
        start: bounds.start,
        end: bounds.end,
        activityKind: input.options.activityKind,
        count: input.options.count,
      });
      if (parsed === null) {
        return yield* new ActivityError({
          message: "PostHog returned unexpected activity data. Check the endpoint configuration.",
        });
      }
      return {
        events: parsed.events,
        truncated: parsed.truncated,
        start: bounds.start,
        end: bounds.end,
        count: input.options.count,
        kind: input.options.activityKind,
      };
    });

    return Layer.succeed(ActivityClient, { fetchActivity });
  }
}
