import {
  ClientSessionIdSchema,
  InboxIdSchema,
  SessionTokenSchema,
  VisitorIdSchema,
  WorkspaceIdSchema,
  type ClientSessionId,
  type InboxId,
  type SessionToken,
  type VisitorId,
  type WorkspaceId,
} from "@respondkit/protocol";
import { z } from "zod";

import { decodeBase64Url, encodeBase64Url } from "./crypto";

const SESSION_TOKEN_VERSION = "v1";
const DEFAULT_SESSION_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

const sessionClaimsSchema = z.strictObject({
  version: z.literal(1),
  sessionId: ClientSessionIdSchema,
  workspaceId: WorkspaceIdSchema,
  inboxId: InboxIdSchema,
  visitorId: VisitorIdSchema,
  customerId: z.string().optional(),
  sessionVersion: z.number().int().nonnegative().optional(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});

export type AnonymousSessionClaims = z.infer<typeof sessionClaimsSchema>;

export interface CreateAnonymousSessionInput {
  readonly signingKey: string;
  readonly sessionId: ClientSessionId;
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly customerId?: string;
  readonly sessionVersion?: number;
  readonly now?: Date;
  readonly lifetimeSeconds?: number;
}

export interface AnonymousSession {
  readonly claims: AnonymousSessionClaims;
  readonly token: SessionToken;
}

function requireSigningKey(value: string): string {
  if (value.length < 16) {
    throw new TypeError("SESSION_SIGNING_KEY must contain at least 16 characters");
  }
  return value;
}

async function importSigningKey(signingKey: string, usage: "sign" | "verify") {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(requireSigningKey(signingKey)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

async function signPayload(signingKey: string, payload: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    "HMAC",
    await importSigningKey(signingKey, "sign"),
    new TextEncoder().encode(`${SESSION_TOKEN_VERSION}.${payload}`),
  );
  return encodeBase64Url(new Uint8Array(signature));
}

export function sessionLifetimeSeconds(
  identity: { readonly exp: number } | null,
  configuredTtl: string | undefined,
  nowMs: number,
): number | undefined {
  if (identity !== null) {
    return identity.exp - Math.floor(nowMs / 1_000);
  }
  if (configuredTtl !== undefined) {
    return Number(configuredTtl);
  }
  return undefined;
}

export async function createAnonymousSession(
  input: CreateAnonymousSessionInput,
): Promise<AnonymousSession> {
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1_000);
  const lifetimeSeconds = input.lifetimeSeconds ?? DEFAULT_SESSION_LIFETIME_SECONDS;
  if (!Number.isSafeInteger(lifetimeSeconds) || lifetimeSeconds < 1) {
    throw new RangeError("Anonymous session lifetime must be at least 1 second");
  }

  const claims = sessionClaimsSchema.parse({
    version: 1,
    sessionId: input.sessionId,
    workspaceId: input.workspaceId,
    inboxId: input.inboxId,
    visitorId: input.visitorId,
    ...(input.customerId === undefined ? {} : { customerId: input.customerId }),
    ...(input.sessionVersion === undefined ? {} : { sessionVersion: input.sessionVersion }),
    issuedAt: nowSeconds,
    expiresAt: nowSeconds + lifetimeSeconds,
  });
  const payload = encodeBase64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const signature = await signPayload(input.signingKey, payload);
  return {
    claims,
    token: SessionTokenSchema.parse(`${SESSION_TOKEN_VERSION}.${payload}.${signature}`),
  };
}

export async function verifyAnonymousSession(input: {
  readonly signingKey: string;
  readonly token: string;
  readonly now?: Date;
}): Promise<AnonymousSessionClaims | null> {
  const parts = input.token.split(".");
  if (parts.length !== 3 || parts[0] !== SESSION_TOKEN_VERSION) {
    return null;
  }
  const payload = parts[1];
  const signature = parts[2];
  if (payload === undefined || signature === undefined) {
    return null;
  }
  const signatureBytes = decodeBase64Url(signature);
  const payloadBytes = decodeBase64Url(payload);
  if (signatureBytes === undefined || payloadBytes === undefined) {
    return null;
  }

  let verified: boolean;
  try {
    verified = await crypto.subtle.verify(
      "HMAC",
      await importSigningKey(input.signingKey, "verify"),
      signatureBytes,
      new TextEncoder().encode(`${SESSION_TOKEN_VERSION}.${payload}`),
    );
  } catch {
    return null;
  }
  if (!verified) {
    return null;
  }

  try {
    const claims = sessionClaimsSchema.parse(
      JSON.parse(new TextDecoder().decode(payloadBytes)) as unknown,
    );
    const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1_000);
    return claims.issuedAt <= nowSeconds + 60 && claims.expiresAt > nowSeconds ? claims : null;
  } catch {
    return null;
  }
}

export function readBearerToken(authorization: string | undefined): string | null {
  if (authorization === undefined) {
    return null;
  }
  const match = /^Bearer ([A-Za-z0-9._~-]+)$/.exec(authorization);
  return match?.[1] ?? null;
}
