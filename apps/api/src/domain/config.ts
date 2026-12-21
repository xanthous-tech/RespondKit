import {
  DeviceContextV1Schema,
  InboxIdSchema,
  InstallationIdSchema,
  JsonValueSchema,
  LanguageTagSchema,
  VisitorIdSchema,
  WorkspaceIdSchema,
} from "@respondkit/protocol";
import { z } from "zod";

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const internalIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_-]+$/);

const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
const loopbackPortWildcardPattern = /^(https?):\/\/(localhost|127\.0\.0\.1|\[::1\]):\*\/?$/i;

export type ParsedOrigin =
  | { readonly kind: "ok"; readonly origin: string }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" };

export function normalizeOrigin(value: string): string {
  const url = new URL(value);

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TypeError("Allowed origins must use HTTP or HTTPS");
  }

  if (url.username !== "" || url.password !== "") {
    throw new TypeError("Allowed origins cannot contain credentials");
  }

  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    throw new TypeError("Allowed origins cannot contain a path, query, or fragment");
  }

  return url.origin;
}

export function parseOptionalOrigin(value: string | undefined): ParsedOrigin {
  if (value === undefined) {
    return { kind: "missing" };
  }
  try {
    return { kind: "ok", origin: normalizeOrigin(value) };
  } catch {
    return { kind: "invalid" };
  }
}

export function normalizeAllowedOrigin(value: string): string {
  const normalized = value.trim();
  const wildcard = loopbackPortWildcardPattern.exec(normalized);
  if (wildcard !== null) {
    return `${wildcard[1]?.toLowerCase()}://${wildcard[2]?.toLowerCase()}:*`;
  }
  if (normalized.includes("*")) {
    throw new TypeError("Origin wildcards are limited to loopback host ports");
  }
  return normalizeOrigin(normalized);
}

export function originAllowlistCandidates(value: string): readonly string[] {
  const origin = normalizeOrigin(value);
  const url = new URL(origin);
  return loopbackHosts.has(url.hostname)
    ? [origin, `${url.protocol}//${url.hostname}:*`]
    : [origin];
}

export const allowedOriginConfigSchema = z
  .string()
  .min(8)
  .max(2048)
  .transform((value, context) => {
    try {
      return normalizeAllowedOrigin(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message: error instanceof Error ? error.message : "Invalid origin",
      });

      return z.NEVER;
    }
  });

const metadataSchema = z
  .record(z.string().min(1).max(64), JsonValueSchema)
  .refine((value) => Object.keys(value).length <= 32, {
    message: "Visitor metadata may contain at most 32 keys",
  })
  .refine((value) => JSON.stringify(value).length <= 16_384, {
    message: "Visitor metadata must serialize to at most 16 KiB",
  });

export const visitorContextSchema = z.strictObject({
  id: VisitorIdSchema,
  installationId: InstallationIdSchema,
  externalUserId: z.string().trim().min(1).max(512).nullish(),
  email: z.string().trim().email().max(320).nullish(),
  posthogDistinctId: z.string().trim().min(1).max(512).nullish(),
  locale: LanguageTagSchema.nullish(),
  timezone: z.string().trim().min(1).max(64).nullish(),
  region: z.string().trim().min(2).max(80).nullish(),
  device: DeviceContextV1Schema.nullish(),
  userAgent: z.string().trim().min(1).max(1024).nullish(),
  metadata: metadataSchema.optional(),
});

export const emailConfigurationSchema = z
  .strictObject({
    from: z.email(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^\r\n]+$/),
    replyDomain: z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/),
    unreadDelaySeconds: z.number().int().positive().default(600),
    operator: z.unknown().optional(),
  })
  .transform(({ operator: _operator, ...config }) => config);

export type EmailConfiguration = z.infer<typeof emailConfigurationSchema>;

export const inboxConfigurationSchema = z.strictObject({
  id: InboxIdSchema,
  name: z.string().trim().min(1).max(160),
  defaultLocale: LanguageTagSchema.optional(),
  allowedOrigins: z.array(allowedOriginConfigSchema).min(1).max(100),
  email: emailConfigurationSchema.optional(),
});

export const productConfigurationSchema = z.strictObject({
  id: internalIdSchema,
  slug: slugSchema,
  name: z.string().trim().min(1).max(160),
  inboxes: z.array(inboxConfigurationSchema).min(1).max(100),
});

export const workspaceConfigurationSchema = z.strictObject({
  id: WorkspaceIdSchema,
  slug: slugSchema,
  name: z.string().trim().min(1).max(160),
  products: z.array(productConfigurationSchema).min(1).max(100),
});

export type VisitorContext = z.infer<typeof visitorContextSchema>;
export type InboxConfiguration = z.infer<typeof inboxConfigurationSchema>;
export type ProductConfiguration = z.infer<typeof productConfigurationSchema>;
export type WorkspaceConfiguration = z.infer<typeof workspaceConfigurationSchema>;
