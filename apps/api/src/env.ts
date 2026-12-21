export interface Env {
  readonly PUBLIC_API_URL?: string;
  readonly ATTACHMENTS?: R2Bucket;
  readonly EMAIL?: {
    send(message: {
      from: string;
      to: string;
      replyTo: string;
      subject: string;
      text: string;
      html?: string;
      headers: Record<string, string>;
    }): Promise<{ messageId: string }>;
  };
  readonly POSTHOG_ACTIVITY_INBOXES?: string;
  readonly [key: `POSTHOG_API_KEY_${string}`]: string | undefined;
  readonly [key: `AGENT_TOKEN_${string}`]: string | undefined;
  readonly [key: `AGENT_NAME_${string}`]: string | undefined;
  readonly DB: D1Database;
  readonly ENVIRONMENT: string;
  readonly SESSION_SIGNING_KEY: string;
  readonly IDENTITY_SIGNING_KEYS?: string;
  readonly [key: `IDENTITY_SIGNING_KEY_${string}`]: string | undefined;
  readonly SESSION_TTL_SECONDS?: string;
}
