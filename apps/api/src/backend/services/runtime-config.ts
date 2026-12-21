import { Context, Layer } from "effect";

import type { Env } from "../../env";

export interface AgentTokenEntry {
  readonly inboxId: string;
  readonly tokenHash: string;
}

function readAgentTokenEntries(env: Env): readonly AgentTokenEntry[] {
  const entries: AgentTokenEntry[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (
      key.startsWith("AGENT_TOKEN_") &&
      typeof value === "string" &&
      /^[a-f0-9]{64}$/.test(value)
    ) {
      entries.push({
        inboxId: key.slice("AGENT_TOKEN_".length),
        tokenHash: value,
      });
    }
  }
  return entries;
}

export class RuntimeConfig extends Context.Service<
  RuntimeConfig,
  {
    readonly sessionSigningKey: string;
    readonly sessionTtlSeconds: string | undefined;
    readonly publicApiUrl: string | undefined;
    readonly identitySigningKeys: string | undefined;
    readonly identitySigningKeyForInbox: (inboxId: string) => string | undefined;
    readonly posthogActivityInboxes: string | undefined;
    readonly posthogApiKeyForInbox: (inboxId: string) => string | undefined;
    readonly agentTokenEntries: () => readonly AgentTokenEntry[];
    readonly agentNameForInbox: (inboxId: string) => string | undefined;
  }
>()("respondkit/RuntimeConfig") {
  static layer(env: Env) {
    return Layer.succeed(RuntimeConfig, {
      sessionSigningKey: env.SESSION_SIGNING_KEY,
      sessionTtlSeconds: env.SESSION_TTL_SECONDS,
      publicApiUrl: env.PUBLIC_API_URL,
      identitySigningKeys: env.IDENTITY_SIGNING_KEYS,
      identitySigningKeyForInbox: (inboxId) => env[`IDENTITY_SIGNING_KEY_${inboxId}`],
      posthogActivityInboxes: env.POSTHOG_ACTIVITY_INBOXES,
      posthogApiKeyForInbox: (inboxId) => env[`POSTHOG_API_KEY_${inboxId}`],
      agentTokenEntries: () => readAgentTokenEntries(env),
      agentNameForInbox: (inboxId) => env[`AGENT_NAME_${inboxId}`],
    });
  }
}
