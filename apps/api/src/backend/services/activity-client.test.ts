import { it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import {
  activityText,
  formatPosthogUtc,
  parseActivityConnection,
  type FetchActivityOptions,
} from "../../domain/activity";
import { ActivityError } from "../errors";
import { ActivityClient } from "./activity-client";

const connection = {
  host: "https://eu.posthog.com" as const,
  projectId: 57374,
  endpoint: "respondkit_customer_activity_v1",
  version: 2,
};
const now = Math.floor(Date.now() / 1000) * 1000;
const columns = [
  "uuid",
  "timestamp",
  "event",
  "distinct_id",
  "session_id",
  "page_path",
  "surface",
  "app_version",
  "error_code",
  "error_type",
  "input_type",
  "pipeline_mode",
];

function row(id = "one", timestamp = now - 10_000, distinctId = "customer", event = "$pageview") {
  return [
    id,
    new Date(timestamp).toISOString(),
    event,
    distinctId,
    "session",
    "/editor?token=private#fragment",
    "web",
    "1.2.3",
    null,
    null,
    null,
    null,
  ];
}

function requestInput() {
  return {
    connection,
    apiKey: "server-secret",
    distinctId: "customer",
    end: now,
    options: { count: 2, minutes: 30, activityKind: "all" as const },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ActivityClient", () => {
  it.effect(
    "pins the configured endpoint, uses a fresh bounded window, deduplicates UUIDs, and returns newest first",
    () => {
      const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        new Request(url, init);
        return Response.json({
          columns,
          endpoint_version: 2,
          results: [
            row("old", now - 2_000),
            row("new", now - 1_000),
            row("new", now - 1_000),
            row("overflow", now - 3_000),
          ],
        });
      });
      return Effect.gen(function* () {
        const client = yield* ActivityClient;
        const result = yield* client.fetchActivity(requestInput());
        expect(result.events.map((item) => item.id)).toEqual(["new", "old"]);
        expect(result.truncated).toBe(true);
        expect(result.events[0]?.path).toBe("/editor");
        expect(result.events[0]?.details).toContain("surface: web");
        expect(result.events[0]?.details).toContain("app_version: 1.2.3");
        const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
        expect(url).toBe(
          `${connection.host}/api/projects/57374/endpoints/${connection.endpoint}/run/`,
        );
        expect(JSON.parse(init.body as string)).toMatchObject({
          refresh: "force",
          version: 2,
          variables: {
            respondkit_distinct_id: "customer",
            respondkit_row_limit: 3,
            respondkit_event_kind: "all",
            respondkit_start_time: formatPosthogUtc(now - 1_800_000),
          },
        });
        expect(init.redirect).toBe("manual");
      }).pipe(Effect.provide(ActivityClient.layer(fetchMock)));
    },
  );

  it.effect("supports events and pageviews activity kinds", () =>
    Effect.gen(function* () {
      const client = yield* ActivityClient;
      const result = yield* client.fetchActivity({
        ...requestInput(),
        options: { count: 10, minutes: 30, activityKind: "events" },
      });
      expect(result.events).toHaveLength(1);
      expect(result.events[0]?.event).toBe("$exception");
    }).pipe(
      Effect.provide(
        ActivityClient.layer(async () =>
          Response.json({
            columns,
            endpoint_version: 2,
            results: [row("ev-1", now - 1_000, "customer", "$exception")],
          }),
        ),
      ),
    ),
  );

  it.each(
    [
      row("bad", now - 1_000, "another-customer"),
      row("bad", now + 1_000),
      row("bad", now - 31 * 60_000),
      row("bad", now - 1_000, "customer", "$set"),
      row("", now - 1_000),
    ].map((value) => [value]),
  )("rejects out-of-scope results", async (bad) => {
    const error = await Effect.runPromise(
      Effect.flip(
        Effect.flatMap(ActivityClient, (client) => client.fetchActivity(requestInput())).pipe(
          Effect.provide(
            ActivityClient.layer(async () => Response.json({ columns, results: [bad] })),
          ),
        ),
      ),
    );
    expect(error).toBeInstanceOf(ActivityError);
    expect(error.message).toContain("unexpected activity data");
  });

  it("rejects pageview filter violations, endpoint version mismatch, oversize bodies, and schema drift", async () => {
    const failWith = async (
      responseFactory: () => Response,
      options: FetchActivityOptions = requestInput().options,
    ) =>
      Effect.runPromise(
        Effect.flip(
          Effect.flatMap(ActivityClient, (client) =>
            client.fetchActivity({ ...requestInput(), options }),
          ).pipe(Effect.provide(ActivityClient.layer(async () => responseFactory()))),
        ),
      );

    expect(
      await failWith(
        () =>
          Response.json({
            columns,
            results: [row("bad", now - 1_000, "customer", "video_explain_failed")],
          }),
        { ...requestInput().options, activityKind: "pageviews" },
      ),
    ).toBeInstanceOf(ActivityError);

    expect(
      await failWith(() => Response.json({ columns, endpoint_version: 99, results: [] })),
    ).toBeInstanceOf(ActivityError);

    expect(await failWith(() => Response.json({ columns: ["other"], results: [] }))).toBeInstanceOf(
      ActivityError,
    );

    expect(await failWith(() => new Response("x".repeat(260_000)))).toBeInstanceOf(ActivityError);

    expect(await failWith(() => Response.json({ columns, results: [[123]] }))).toBeInstanceOf(
      ActivityError,
    );
  });

  it.each([401, 403, 429, 500])(
    "reports HTTP %s without leaking provider bodies",
    async (status) => {
      const error = await Effect.runPromise(
        Effect.flip(
          Effect.flatMap(ActivityClient, (client) => client.fetchActivity(requestInput())).pipe(
            Effect.provide(
              ActivityClient.layer(
                async () => new Response("server-secret private analytics", { status }),
              ),
            ),
          ),
        ),
      );
      expect(error).toBeInstanceOf(ActivityError);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).not.toContain("server-secret");
    },
  );

  it("validates configuration, bounds, and strips formatting from activity text", async () => {
    const raw = JSON.stringify({ inbox_public_test: connection });
    expect(parseActivityConnection(raw, "inbox_public_test")).toEqual({
      ok: true,
      connection,
    });
    expect(parseActivityConnection(raw, "another-inbox")).toMatchObject({
      ok: false,
      kind: "unconfigured",
    });
    expect(parseActivityConnection("not-json", "inbox_public_test")).toMatchObject({
      ok: false,
      kind: "invalid",
    });
    expect(
      parseActivityConnection(
        JSON.stringify({ inbox_public_test: { host: "https://evil.test" } }),
        "inbox_public_test",
      ),
    ).toMatchObject({
      ok: false,
      kind: "invalid",
    });

    const mock = vi.fn();
    const runFail = (override: Partial<ReturnType<typeof requestInput>>) =>
      Effect.runPromise(
        Effect.flip(
          Effect.flatMap(ActivityClient, (client) =>
            client.fetchActivity({ ...requestInput(), ...override }),
          ).pipe(Effect.provide(ActivityClient.layer(mock))),
        ),
      );

    expect((await runFail({ distinctId: "" })).message).toContain("no valid PostHog");
    expect(
      (await runFail({ options: { count: 0, minutes: 30, activityKind: "all" } })).message,
    ).toContain("count 1-100");
    expect((await runFail({ end: -1 })).message).toContain("time window is invalid");
    expect(mock).not.toHaveBeenCalled();

    expect(activityText("`hello` @everyone https://example.com\nworld")).toBe(
      "hello ＠everyone example.com world",
    );
  });

  it("handles network timeouts, request failures, and redirects safely", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const runFail = (fetcher: typeof fetch) =>
      Effect.runPromise(
        Effect.flip(
          Effect.flatMap(ActivityClient, (client) => client.fetchActivity(requestInput())).pipe(
            Effect.provide(ActivityClient.layer(fetcher)),
          ),
        ),
      );

    expect(
      (
        await runFail(async () => {
          throw new DOMException("timeout", "TimeoutError");
        })
      ).message,
    ).toContain("did not respond in time");

    expect(
      (
        await runFail(async () => {
          throw new TypeError("Invalid request option");
        })
      ).message,
    ).toContain("could not send the PostHog request");

    const redirectMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(new Request(url, init).redirect).toBe("manual");
      return new Response(null, {
        status: 302,
        headers: { location: "https://unrelated.example/" },
      });
    });
    expect((await runFail(redirectMock)).message).toContain("HTTP 302");
    expect(redirectMock).toHaveBeenCalledTimes(1);

    const brokenBodyError = await runFail(
      async () =>
        ({
          ok: true,
          status: 200,
          text: async () => {
            throw new DOMException("timeout", "TimeoutError");
          },
        }) as unknown as Response,
    );
    expect(brokenBodyError.message).toContain("did not respond in time");
  });
});
