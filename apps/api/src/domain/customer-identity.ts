import { z } from "zod";

import { decodeBase64Url } from "./crypto";

const claimsSchema = z.strictObject({
  aud: z.literal("respondkit"),
  inboxId: z.string().min(1),
  sub: z.string().min(1).max(256),
  email: z.email().max(320).optional(),
  iat: z.number().int(),
  exp: z.number().int(),
});

const headerSchema = z.strictObject({
  alg: z.literal("HS256"),
  typ: z.literal("JWT"),
});

export type VerifiedCustomerIdentity = z.infer<typeof claimsSchema>;

function resolveSigningSecret(input: {
  readonly inboxId: string;
  readonly signingKeys: string | undefined;
  readonly signingKey?: string | undefined;
}): string {
  const configured =
    input.signingKey ??
    z.record(z.string(), z.string().min(32)).parse(JSON.parse(input.signingKeys ?? "{}"))[
      input.inboxId
    ];
  return z.string().min(32).parse(configured);
}

function decodeJwtPart(value: string): Uint8Array<ArrayBuffer> {
  const bytes = decodeBase64Url(value);
  if (bytes === undefined) {
    throw new Error("Invalid JWT encoding");
  }
  return bytes;
}

export async function verifyCustomerIdentity(input: {
  readonly token: string;
  readonly inboxId: string;
  readonly signingKeys: string | undefined;
  readonly signingKey?: string | undefined;
  readonly now?: number;
}): Promise<VerifiedCustomerIdentity | null> {
  try {
    const secret = resolveSigningSecret(input);
    const [header, payload, signature, extra] = input.token.split(".");
    if (!header || !payload || !signature || extra !== undefined) {
      return null;
    }
    const parsedHeader = JSON.parse(new TextDecoder().decode(decodeJwtPart(header))) as unknown;
    headerSchema.parse(parsedHeader);
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      decodeJwtPart(signature),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    if (!valid) {
      return null;
    }
    const claims = claimsSchema.parse(JSON.parse(new TextDecoder().decode(decodeJwtPart(payload))));
    const now = input.now ?? Math.floor(Date.now() / 1_000);
    if (
      claims.inboxId !== input.inboxId ||
      claims.iat > now + 30 ||
      claims.exp <= now ||
      claims.exp <= claims.iat ||
      claims.exp - claims.iat > 300
    ) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}
