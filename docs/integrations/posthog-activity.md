# PostHog activity in the Agent API

When PostHog is configured for an inbox, `GET /v1/agent/threads/:id` queries the inbox's saved PostHog endpoint for that thread visitor's distinct ID and includes up to 20 matching events from the last seven days in the `activity` field. Activity never enters the customer transcript, and PostHog errors return `{ "error": "..." }` in `activity` without blocking transcript reads.

The exact thread visitor's browser-reported PostHog distinct ID is used. There is no email fallback or automatic expansion across person aliases. Hosts already supplying `posthogDistinctId` need no client update; hosts without it must provide it in customer context.

## Configuration

`POSTHOG_ACTIVITY_INBOXES` is a JSON object mapping inbox IDs to fixed connections. Host supports PostHog EU and US Cloud.

```json
{
  "inbox_captioner_public": {
    "host": "https://eu.posthog.com",
    "projectId": 57374,
    "endpoint": "respondkit_customer_activity_v1",
    "version": 2
  }
}
```

Store credentials separately as `POSTHOG_API_KEY_<inbox ID>` Worker secrets. Use a key restricted to the target project and `endpoint:read`. No `query:read`, write scopes, or client-side token is needed. Do not commit the value.

The saved endpoint uses [posthog-activity.sql](./posthog-activity.sql). Its five dedicated PostHog variables are `respondkit_distinct_id` (String), `respondkit_start_time` (String), `respondkit_end_time` (String), `respondkit_event_kind` (String), and `respondkit_row_limit` (Number). All five are supplied and validated by the service.

Times sent to PostHog are UTC at second precision. The query enforces a maximum seven-day window ending at the request timestamp and a maximum 101 returned rows. The response is validated for identity, time bounds, event filters, and expected columns before being returned.

`all` includes custom events and `$pageview`, `$pageleave`, `$screen`, `$exception`, `$rageclick`. `events` includes custom events and `$exception`, `$rageclick`. `pageviews` includes only `$pageview`. Autocapture, web vitals, identification, and property updates are excluded. Only selected properties are exposed; paths lose query strings and fragments, and text is bounded and sanitized.

The endpoint is not materialized. Requests pass `refresh: "force"` to bypass response caching.

## Runtime and deployment

1. Configure the endpoint and its variables in PostHog; pin its tested version.
2. Provision the per-inbox Worker secret `POSTHOG_API_KEY_<inbox ID>` and `POSTHOG_ACTIVITY_INBOXES` setting.
3. Deploy the API. No database migration is required.

The query uses a 12-second timeout and `redirect: "manual"` so credentials are never forwarded across redirects. No event rows are persisted in D1.

## Verification

Run `pnpm check`, `pnpm test:all`, and `pnpm build:all`. Unit and API tests live in `apps/api/src/activity-service.test.ts` and `apps/api/src/agent-api.test.ts`.
