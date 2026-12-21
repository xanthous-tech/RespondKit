import { z } from "zod";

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
  readonly id: string;
  readonly timestamp: number;
  readonly event: string;
  readonly path: string;
  readonly details: string;
}

export interface ActivityResult {
  readonly events: ActivityEvent[];
  readonly truncated: boolean;
  readonly start: number;
  readonly end: number;
  readonly count: number;
  readonly kind: ActivityKind;
}

export interface FetchActivityOptions {
  readonly count: number;
  readonly minutes: number;
  readonly activityKind: ActivityKind;
}

export type ActivityConnectionLookup =
  | { readonly ok: true; readonly connection: ActivityConnection }
  | { readonly ok: false; readonly kind: "unconfigured" | "invalid"; readonly message: string };

export function parseActivityConnection(
  rawInboxes: string | undefined,
  inboxId: string,
): ActivityConnectionLookup {
  let connections: Record<string, unknown>;
  try {
    connections = z.record(z.string(), z.unknown()).parse(JSON.parse(rawInboxes ?? "{}"));
  } catch {
    return {
      ok: false,
      kind: "invalid",
      message:
        "PostHog activity configuration is invalid. Ask the server administrator to check it.",
    };
  }
  if (!Object.hasOwn(connections, inboxId)) {
    return {
      ok: false,
      kind: "unconfigured",
      message: "PostHog activity is not configured for this inbox.",
    };
  }
  const parsed = connectionSchema.safeParse(connections[inboxId]);
  if (!parsed.success) {
    return {
      ok: false,
      kind: "invalid",
      message: "PostHog activity configuration is invalid for this inbox.",
    };
  }
  return { ok: true, connection: parsed.data };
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

export type ActivityWindowValidation =
  | { readonly ok: true; readonly start: number; readonly end: number }
  | { readonly ok: false; readonly message: string };

export function validateActivityWindow(
  distinctId: string,
  options: FetchActivityOptions,
  end: number,
): ActivityWindowValidation {
  const { count, minutes, activityKind } = options;
  if (!distinctId.trim() || distinctId.length > 512) {
    return {
      ok: false,
      message: "This customer has no valid PostHog distinct ID. The host app must supply one.",
    };
  }
  const validBounds =
    Number.isInteger(count) &&
    count >= 1 &&
    count <= 100 &&
    Number.isInteger(minutes) &&
    minutes >= 1 &&
    minutes <= 10080 &&
    ["all", "pageviews", "events"].includes(activityKind);
  if (!validBounds) {
    return {
      ok: false,
      message: "Use count 1-100, minutes 1-10080, and kind all, pageviews, or events.",
    };
  }
  if (!Number.isFinite(end) || end < 0) {
    return { ok: false, message: "The activity time window is invalid." };
  }
  const roundedEnd = Math.floor(end / 1000) * 1000;
  return { ok: true, start: roundedEnd - minutes * 60_000, end: roundedEnd };
}

export function formatPosthogUtc(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 19).replace("T", " ");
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
): string | null {
  const value = row[columns.indexOf(name)];
  if (value === null) {
    return "";
  }
  if (typeof value !== "string") {
    return null;
  }
  return value;
}

function readRequiredColumns(
  row: readonly unknown[],
  columns: readonly string[],
): Map<string, string> | null {
  if (row.length !== columns.length) {
    return null;
  }
  const values = new Map<string, string>();
  for (const name of requiredColumns) {
    const read = readColumnValue(row, columns, name);
    if (read === null) {
      return null;
    }
    values.set(name, read);
  }
  return values;
}

function isAllowedActivityEvent(event: string, activityKind: ActivityKind): boolean {
  if (!event) {
    return false;
  }
  if (activityKind === "pageviews" && event !== "$pageview") {
    return false;
  }
  const allowed = allowedSystemEvents(activityKind);
  return !event.startsWith("$") || allowed.includes(event);
}

function formatActivityDetails(values: ReadonlyMap<string, string>): string {
  return requiredColumns
    .slice(5)
    .map((name) => {
      const value = values.get(name) ?? "";
      return value ? `${name}: ${activityText(value, 60)}` : "";
    })
    .filter(Boolean)
    .join(" · ");
}

function parseActivityRow(
  row: readonly unknown[],
  columns: readonly string[],
  bounds: {
    readonly distinctId: string;
    readonly start: number;
    readonly end: number;
    readonly activityKind: ActivityKind;
  },
): ActivityEvent | null {
  const values = readRequiredColumns(row, columns);
  if (values === null) {
    return null;
  }
  const timestamp = Date.parse(values.get("timestamp") ?? "");
  const event = values.get("event") ?? "";
  const id = values.get("uuid") ?? "";
  const inBounds =
    values.get("distinct_id") === bounds.distinctId &&
    Number.isFinite(timestamp) &&
    timestamp >= bounds.start &&
    timestamp <= bounds.end;
  if (!id || !inBounds || !isAllowedActivityEvent(event, bounds.activityKind)) {
    return null;
  }
  const path = (values.get("page_path") ?? "").split(/[?#]/, 1)[0] ?? "";
  return {
    id,
    timestamp,
    event: activityText(event, 100),
    path: activityText(path, 180),
    details: formatActivityDetails(values),
  };
}

export function parseActivityResponseBody(
  text: string,
  expectedVersion: number,
  bounds: {
    readonly distinctId: string;
    readonly start: number;
    readonly end: number;
    readonly activityKind: ActivityKind;
    readonly count: number;
  },
): { readonly events: ActivityEvent[]; readonly truncated: boolean } | null {
  if (text.length > 256_000) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = responseSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const data = parsed.data;
  if (data.endpoint_version !== undefined && data.endpoint_version !== expectedVersion) {
    return null;
  }
  if (
    requiredColumns.some((name) => !data.columns.includes(name)) ||
    new Set(data.columns).size !== data.columns.length
  ) {
    return null;
  }
  const events: ActivityEvent[] = [];
  const seen = new Set<string>();
  for (const row of data.results) {
    const item = parseActivityRow(row, data.columns, bounds);
    if (item === null) {
      return null;
    }
    if (seen.has(item.id)) {
      continue;
    }
    seen.add(item.id);
    events.push(item);
  }
  events.sort((left, right) => right.timestamp - left.timestamp || right.id.localeCompare(left.id));
  return {
    events: events.slice(0, bounds.count),
    truncated: data.results.length > bounds.count,
  };
}

export function activityHttpErrorMessage(status: number): string {
  if (status === 401 || status === 403) {
    return `PostHog activity failed (HTTP ${status}). Check the configured key's project and endpoint:read permission.`;
  }
  if (status === 429) {
    return `PostHog activity failed (HTTP ${status}). PostHog is rate limited; try again shortly.`;
  }
  return `PostHog activity failed (HTTP ${status}). Try again or check the saved PostHog endpoint.`;
}
