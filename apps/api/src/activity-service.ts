import { z } from "zod";
import type { Env } from "./env";

export class ActivityError extends Error {}

export type ActivityKind = "all" | "pageviews" | "events";

const connectionSchema = z.object({
  host: z.enum(["https://eu.posthog.com", "https://us.posthog.com"]),
  projectId: z.number().int().positive(),
  endpoint: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  version: z.number().int().positive(),
});

const responseSchema = z.object({
  columns: z.array(z.string()).max(30),
  results: z.array(z.array(z.unknown())).max(101),
  endpoint_version: z.number().optional(),
});

const requiredColumns = [
  "uuid",
  "timestamp",
  "event",
  "distinct_id",
  "page_path",
  "surface",
  "app_version",
  "error_code",
  "error_type",
  "input_type",
  "pipeline_mode",
] as const;

export type ActivityConnection = z.infer<typeof connectionSchema>;

export interface ActivityEvent {
  id: string;
  timestamp: number;
  event: string;
  path: string;
  details: string;
}

export interface ActivityResult {
  events: ActivityEvent[];
  truncated: boolean;
  start: number;
  end: number;
  count: number;
  kind: ActivityKind;
}

export interface FetchActivityOptions {
  count: number;
  minutes: number;
  activityKind: ActivityKind;
}

export function activityConnection(env: Env, inboxId: string): ActivityConnection {
  let connections: Record<string, unknown>;
  try {
    connections = z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(env.POSTHOG_ACTIVITY_INBOXES ?? "{}"));
  } catch {
    throw new ActivityError(
      "PostHog activity configuration is invalid. Ask the server administrator to check it.",
    );
  }
  if (!Object.hasOwn(connections, inboxId)) {
    throw new ActivityError("PostHog activity is not configured for this inbox.");
  }
  const parsed = connectionSchema.safeParse(connections[inboxId]);
  if (!parsed.success) {
    throw new ActivityError("PostHog activity configuration is invalid for this inbox.");
  }
  return parsed.data;
}

export function activityText(value: string, limit = 160): string {
  return Array.from(
    value
      .replace(/[\p{Cc}\p{Cf}]/gu, " ")
      .replace(/[`*_~|<>[\]\\]/g, "")
      .replaceAll("@", "＠")
      .replace(/https?:\/\//gi, ""),
  )
    .slice(0, limit)
    .join("");
}

function validateActivityRequest(
  distinctId: string,
  options: FetchActivityOptions,
  end: number,
): { start: number; end: number } {
  const { count, minutes, activityKind } = options;
  if (!distinctId.trim() || distinctId.length > 512) {
    throw new ActivityError(
      "This customer has no valid PostHog distinct ID. The host app must supply one.",
    );
  }
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    count > 100 ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > 10080 ||
    !["all", "pageviews", "events"].includes(activityKind)
  ) {
    throw new ActivityError(
      "Use count 1-100, minutes 1-10080, and kind all, pageviews, or events.",
    );
  }
  if (!Number.isFinite(end) || end < 0) {
    throw new ActivityError("The activity time window is invalid.");
  }
  const roundedEnd = Math.floor(end / 1000) * 1000;
  return { start: roundedEnd - minutes * 60_000, end: roundedEnd };
}

function allowedSystemEvents(activityKind: ActivityKind): readonly string[] {
  if (activityKind === "pageviews") {
    return ["$pageview"];
  }
  if (activityKind === "events") {
    return ["$exception", "$rageclick"];
  }
  return ["$pageview", "$pageleave", "$screen", "$exception", "$rageclick"];
}

function readColumnValue(
  row: readonly unknown[],
  columns: readonly string[],
  name: string,
): string {
  const value = row[columns.indexOf(name)];
  if (value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new Error("Unexpected activity column type");
  }
  return value;
}

function parseActivityRow(
  row: readonly unknown[],
  columns: readonly string[],
  bounds: {
    distinctId: string;
    start: number;
    end: number;
    activityKind: ActivityKind;
  },
): ActivityEvent {
  if (row.length !== columns.length) {
    throw new Error("Row length mismatch");
  }
  const get = (name: string) => readColumnValue(row, columns, name);
  const timestamp = Date.parse(get("timestamp"));
  const event = get("event");
  const distinctId = get("distinct_id");
  if (
    distinctId !== bounds.distinctId ||
    !Number.isFinite(timestamp) ||
    timestamp < bounds.start ||
    timestamp > bounds.end ||
    !event
  ) {
    throw new Error("Out of scope activity row");
  }
  const allowed = allowedSystemEvents(bounds.activityKind);
  if (
    (event.startsWith("$") && !allowed.includes(event)) ||
    (bounds.activityKind === "pageviews" && event !== "$pageview")
  ) {
    throw new Error("Disallowed system event");
  }
  const id = get("uuid");
  if (!id) {
    throw new Error("Missing event UUID");
  }
  const path = get("page_path").split(/[?#]/, 1)[0] ?? "";
  const details = requiredColumns
    .slice(5)
    .map((name) => {
      const value = get(name);
      return value ? `${name}: ${activityText(value, 60)}` : "";
    })
    .filter(Boolean)
    .join(" · ");
  return {
    id,
    timestamp,
    event: activityText(event, 100),
    path: activityText(path, 180),
    details,
  };
}

function parseActivityBody(
  text: string,
  expectedVersion: number,
  bounds: {
    distinctId: string;
    start: number;
    end: number;
    activityKind: ActivityKind;
    count: number;
  },
): { events: ActivityEvent[]; truncated: boolean } {
  if (text.length > 256_000) {
    throw new Error("Response too large");
  }
  const data = responseSchema.parse(JSON.parse(text));
  if (data.endpoint_version !== undefined && data.endpoint_version !== expectedVersion) {
    throw new Error("Endpoint version mismatch");
  }
  if (
    requiredColumns.some((name) => !data.columns.includes(name)) ||
    new Set(data.columns).size !== data.columns.length
  ) {
    throw new Error("Unexpected activity columns");
  }
  const events: ActivityEvent[] = [];
  const seen = new Set<string>();
  for (const row of data.results) {
    const parsed = parseActivityRow(row, data.columns, bounds);
    if (seen.has(parsed.id)) {
      continue;
    }
    seen.add(parsed.id);
    events.push(parsed);
  }
  events.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
  return {
    events: events.slice(0, bounds.count),
    truncated: data.results.length > bounds.count,
  };
}

function httpErrorGuidance(status: number): string {
  if (status === 401 || status === 403) {
    return "Check the configured key's project and endpoint:read permission.";
  }
  if (status === 429) {
    return "PostHog is rate limited; try again shortly.";
  }
  return "Try again or check the saved PostHog endpoint.";
}

export async function fetchActivity(input: {
  connection: ActivityConnection;
  apiKey: string;
  distinctId: string;
  options: FetchActivityOptions;
  end: number;
}): Promise<ActivityResult> {
  const { count, activityKind } = input.options;
  const { start, end } = validateActivityRequest(input.distinctId, input.options, input.end);
  const utc = (value: number) => new Date(value).toISOString().slice(0, 19).replace("T", " ");
  const timeout = AbortSignal.timeout(12_000);
  const timedOut = (error: unknown) =>
    timeout.aborted || (error instanceof DOMException && error.name === "TimeoutError");

  let response: Response;
  try {
    response = await fetch(
      `${input.connection.host}/api/projects/${input.connection.projectId}/endpoints/${input.connection.endpoint}/run/`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${input.apiKey}`, "content-type": "application/json" },
        redirect: "manual",
        signal: timeout,
        body: JSON.stringify({
          version: input.connection.version,
          refresh: "force",
          variables: {
            respondkit_distinct_id: input.distinctId,
            respondkit_start_time: utc(start),
            respondkit_end_time: utc(end),
            respondkit_event_kind: activityKind,
            respondkit_row_limit: count + 1,
          },
        }),
      },
    );
  } catch (error) {
    const isTimeout = timedOut(error);
    console.warn("posthog_activity_request_failed", {
      reason: isTimeout ? "timeout" : "request_failed",
    });
    throw new ActivityError(
      isTimeout
        ? "PostHog did not respond in time. Retry the request."
        : "The server could not send the PostHog request. Retry or ask the server administrator to check the connection.",
    );
  }

  if (!response.ok) {
    throw new ActivityError(
      `PostHog activity failed (HTTP ${response.status}). ${httpErrorGuidance(response.status)}`,
    );
  }

  try {
    const text = await response.text();
    const { events, truncated } = parseActivityBody(text, input.connection.version, {
      distinctId: input.distinctId,
      start,
      end,
      activityKind,
      count,
    });
    return {
      events,
      truncated,
      start,
      end,
      count,
      kind: activityKind,
    };
  } catch (error) {
    if (timedOut(error)) {
      throw new ActivityError("PostHog did not respond in time. Retry the request.");
    }
    throw new ActivityError(
      "PostHog returned unexpected activity data. Check the endpoint configuration.",
    );
  }
}
