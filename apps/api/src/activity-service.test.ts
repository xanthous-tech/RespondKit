import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createTestEnv, seedTopology, TEST_TOPOLOGY } from "../test/fixtures";
import { ActivityError, activityConnection, activityText, fetchActivity } from "./activity-service";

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

function row(id = "one", timestamp = now - 10000, distinctId = "customer", event = "$pageview") {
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

function input() {
  return {
    connection,
    apiKey: "server-secret",
    distinctId: "customer",
    end: now,
    options: { count: 2, minutes: 30, activityKind: "all" as const },
  };
}

function apiEnv(inboxes: unknown = { [TEST_TOPOLOGY.inboxId]: connection }) {
  return createTestEnv({
    POSTHOG_ACTIVITY_INBOXES: typeof inboxes === "string" ? inboxes : JSON.stringify(inboxes),
    [`POSTHOG_API_KEY_${TEST_TOPOLOGY.inboxId}`]: "server-secret",
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await seedTopology();
});

describe("PostHog activity service", () => {
  it("pins the configured endpoint, uses a fresh bounded window, deduplicates UUIDs, and returns newest first", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      new Request(url, init);
      return Response.json({
        columns,
        endpoint_version: 2,
        results: [
          row("old", now - 2000),
          row("new", now - 1000),
          row("new", now - 1000),
          row("overflow", now - 3000),
        ],
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = await fetchActivity(input());
    expect(result.events.map((x) => x.id)).toEqual(["new", "old"]);
    expect(result.truncated).toBe(true);
    expect(result.events[0]?.path).toBe("/editor");
    expect(result.events[0]?.details).toContain("surface: web");
    expect(result.events[0]?.details).toContain("app_version: 1.2.3");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${connection.host}/api/projects/57374/endpoints/${connection.endpoint}/run/`);
    expect(JSON.parse(init.body as string)).toMatchObject({
      refresh: "force",
      version: 2,
      variables: {
        respondkit_distinct_id: "customer",
        respondkit_row_limit: 3,
        respondkit_event_kind: "all",
        respondkit_start_time: new Date(now - 1800000).toISOString().slice(0, 19).replace("T", " "),
      },
    });
    expect(init.redirect).toBe("manual");
  });

  it("supports events and pageviews activity kinds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          columns,
          endpoint_version: 2,
          results: [row("ev-1", now - 1000, "customer", "$exception")],
        }),
      ),
    );
    const eventsResult = await fetchActivity({
      ...input(),
      options: { count: 10, minutes: 30, activityKind: "events" },
    });
    expect(eventsResult.events).toHaveLength(1);
    expect(eventsResult.events[0]?.event).toBe("$exception");
  });

  it.each(
    [
      row("bad", now - 1000, "another-customer"),
      row("bad", now + 1000),
      row("bad", now - 31 * 60000),
      row("bad", now - 1000, "customer", "$set"),
      row("", now - 1000),
    ].map((value) => [value]),
  )("rejects out-of-scope results", async (bad) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ columns, results: [bad] })),
    );
    await expect(fetchActivity(input())).rejects.toThrow("unexpected activity data");
  });

  it("rejects pageview filter violations, endpoint version mismatch, oversize bodies, and schema drift", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          columns,
          results: [row("bad", now - 1000, "customer", "video_explain_failed")],
        }),
      ),
    );
    await expect(
      fetchActivity({ ...input(), options: { ...input().options, activityKind: "pageviews" } }),
    ).rejects.toThrow(ActivityError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ columns, endpoint_version: 99, results: [] })),
    );
    await expect(fetchActivity(input())).rejects.toThrow(ActivityError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ columns: ["other"], results: [] })),
    );
    await expect(fetchActivity(input())).rejects.toThrow(ActivityError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(260_000))),
    );
    await expect(fetchActivity(input())).rejects.toThrow(ActivityError);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ columns, results: [[123]] })),
    );
    await expect(fetchActivity(input())).rejects.toThrow(ActivityError);
  });

  it.each([401, 403, 429, 500])(
    "reports HTTP %s without leaking provider bodies",
    async (status) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("server-secret private analytics", { status })),
      );
      await expect(fetchActivity(input())).rejects.toThrow(`HTTP ${status}`);
      try {
        await fetchActivity(input());
      } catch (error) {
        expect(String(error)).not.toContain("server-secret");
      }
    },
  );

  it("validates configuration, bounds, and strips formatting from activity text", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    expect(activityConnection(apiEnv(), TEST_TOPOLOGY.inboxId)).toEqual(connection);
    expect(() => activityConnection(apiEnv(), "another-inbox")).toThrow("not configured");
    expect(() => activityConnection(apiEnv("not-json"), TEST_TOPOLOGY.inboxId)).toThrow("invalid");
    expect(() =>
      activityConnection(
        apiEnv({ [TEST_TOPOLOGY.inboxId]: { host: "https://evil.test" } }),
        TEST_TOPOLOGY.inboxId,
      ),
    ).toThrow("invalid for this inbox");
    await expect(fetchActivity({ ...input(), distinctId: "" })).rejects.toThrow("no valid PostHog");
    await expect(
      fetchActivity({ ...input(), options: { count: 0, minutes: 30, activityKind: "all" } }),
    ).rejects.toThrow("count 1-100");
    await expect(fetchActivity({ ...input(), end: -1 })).rejects.toThrow("time window is invalid");
    expect(mock).not.toHaveBeenCalled();

    expect(activityText("`hello` @everyone https://example.com\nworld")).toBe(
      "hello ＠everyone example.com world",
    );
  });

  it("handles network timeouts, request failures, and redirects safely", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new DOMException("timeout", "TimeoutError");
      }),
    );
    await expect(fetchActivity(input())).rejects.toThrow("did not respond in time");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Invalid request option");
      }),
    );
    await expect(fetchActivity(input())).rejects.toThrow("could not send the PostHog request");

    const redirectMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(new Request(url, init).redirect).toBe("manual");
      return new Response(null, {
        status: 302,
        headers: { location: "https://unrelated.example/" },
      });
    });
    vi.stubGlobal("fetch", redirectMock);
    await expect(fetchActivity(input())).rejects.toThrow("HTTP 302");
    expect(redirectMock).toHaveBeenCalledTimes(1);
  });
});
