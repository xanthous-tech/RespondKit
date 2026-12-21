# RespondKit

RespondKit is a support chat stack for indie products. Customers talk in a React, React Native, SwiftUI, or Android Compose widget, and external support runners read threads and send replies through an inbox-scoped HTTP Agent API.

The runtime is one Cloudflare Worker bundle backed by D1, R2 for private file attachments, and a minute cron for unread customer follow-up email. Messages write atomically to D1 with no Cloudflare Workflows, Discord bot, backend translation service, Durable Object, or WebSocket.

## Native widgets

The repo includes a root Swift Package (`RespondKitCore` + `RespondKitUI`, iOS 18+) and Kotlin/Compose modules under `native/android` (API 26+). Apps provide custom triggers and unread indicators, then present the SDK conversation UI full screen. Visible iOS transcripts acknowledge each newly loaded reply cursor; closed chats remain unread. Unread state refreshes in the foreground; native push notifications are outside this version. SwiftUI supports an explicit foreground color for solid accent buttons, including dark icons on light brand colors.

See the [native integration and demo guide](docs/native/README.md) for SPM setup, local Android builds, identity/persistence, and simulator tests. See the [shared release process](docs/native/releases.md) for versioned SwiftPM and Maven Central distribution.

## React Native

`@respondkit/react-native` provides a native iOS/Android screen with the same conversation features, greeting, email capture, and device diagnostics. See the [React Native integration guide](packages/react-native/README.md) and [runnable example](apps/native-example/README.md).

## Repository

```text
apps/
  api/          Hono Worker, Agent API, email follow-up, D1 migrations, setup scripts
  web/          Documentation site and agent Markdown exports
  widget/       Vite playground and Playwright browser host
packages/
  protocol/     public v1 DTOs, validation, and opaque IDs
  api-client/   retry-safe customer API client
  react/        embeddable Tailwind v4 + shadcn customer widget
  react-native/ native React Native screen and TypeScript store
  workspaces/   workspace/product/inbox/origin/visitor persistence
  conversations/ thread, message, and transcript cursor persistence
```

Feature packages export TypeScript source directly. Only `apps/api`, `apps/web`, and `apps/widget` build production bundles.

## Key-free development

Requirements: Node.js 22.18 or newer and pnpm 10.33.2.

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test:all
pnpm build:all
pnpm --dir apps/widget test:e2e
```

The API suite runs against Cloudflare's local Vitest pool with an isolated D1 database and local R2 bucket. PostHog activity and email provider calls use injected mocks. These commands do not need external credentials.

Run the widget playground with:

```bash
pnpm dev:widget
```

## Local Cloudflare topology

Copy the example and replace its placeholder IDs:

```bash
cp apps/api/config/workspaces.example.json apps/api/config/workspaces.local.json
pnpm config:apply --local
```

`config:apply` validates the complete workspace, product, inbox, and origin topology, applies the checked-in D1 migrations, and idempotently seeds the local database.

Inbox origin allowlists accept exact production origins and loopback any-port patterns such as `http://localhost:*` or `http://127.0.0.1:*`. Wildcards are rejected for non-loopback hosts so a development convenience cannot expose an inbox to arbitrary websites.

Live local API development additionally needs an uncommitted `apps/api/.dev.vars`, based on `apps/api/.dev.vars.example`. Do not commit it. Remote deployments should use `wrangler secret put` for secrets rather than plaintext configuration.

## React integration

The host app needs React 18.2 or newer, Tailwind CSS v4, and `@tailwindcss/vite`. Import the widget and its stylesheet once at the application entry point:

```tsx
import { RespondKitWidget } from "@respondkit/react";
import "@respondkit/react/styles.css";

export function Support() {
  return (
    <RespondKitWidget
      apiBaseUrl="https://support.example.com"
      title="Example Support"
      context={{
        inboxId: "inbox_example_public",
        userId: currentUser.id,
        email: currentUser.email,
        posthogDistinctId: posthog.get_distinct_id(),
        locale: navigator.language,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        path: window.location.pathname,
        metadata: { plan: currentUser.plan },
      }}
    />
  );
}
```

The widget preserves a browser visitor through anonymous use and login. Customer-supplied IDs remain advisory; pass `getIdentityToken` from an authenticated backend and `identityPending` from your auth state to link conversations to a verified account and restore history on another browser. Logout and account changes isolate subsequent history. See [persistent visitors and verified customer history](docs/architecture/customer-identity.md) for signing, aliases, migration, and rollout instructions.

The package uses shadcn primitives with Tailwind v4 utilities namespaced as `ac:` and does not import Tailwind preflight, so it can coexist with the host product's Tailwind/shadcn theme.

## Support Agent API and integrations

- Support runner HTTP API: see [apps/web/content/docs/agent-api.mdx](apps/web/content/docs/agent-api.mdx) for `GET /v1/agent/threads`, `GET /v1/agent/threads/:id`, `POST /v1/agent/threads/:id/replies`, and `GET /v1/agent/threads/:id/attachments/:attachmentId`.
- Unread follow-up email and customer email replies: see [docs/integrations/cloudflare-email.md](docs/integrations/cloudflare-email.md).
- Private R2 attachments: see [docs/integrations/attachments.md](docs/integrations/attachments.md).
- Optional PostHog customer activity: see [docs/integrations/posthog-activity.md](docs/integrations/posthog-activity.md).

## Credential-backed validation

The implementation and automated tests are key-free. Before a staging deployment, provision:

- a random customer-session signing secret (`SESSION_SIGNING_KEY`)
- per-inbox SHA-256 hashed agent bearer tokens (`AGENT_TOKEN_<inboxId>`)
- optional per-inbox identity signing keys (`IDENTITY_SIGNING_KEY_<inboxId>`)
- optional PostHog endpoint read keys (`POSTHOG_API_KEY_<inboxId>`)
- optional Cloudflare Email Service sending and routing bindings
