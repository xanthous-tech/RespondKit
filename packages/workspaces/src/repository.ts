import type { InboxId, VisitorId, WorkspaceId } from "@respondkit/protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";

import type { VisitorContext } from "./config";
import { originAllowlistCandidates } from "./config";
import {
  allowedOrigins,
  inboxes,
  products,
  visitorCustomers,
  visitors,
  workspaces,
  type VisitorRow,
} from "./schema";

export interface InboxContext {
  readonly workspaceId: WorkspaceId;
  readonly workspaceSlug: string;
  readonly workspaceName: string;
  readonly productId: string;
  readonly productSlug: string;
  readonly productName: string;
  readonly inboxId: InboxId;
  readonly inboxName: string;
  readonly defaultLocale: string | null;
}

export interface CustomerAuthContext {
  readonly inbox: InboxContext;
  readonly originAllowed: boolean;
  readonly visitor: VisitorRow | null;
  readonly customerId: string | null;
}

export interface UpsertVisitorInput extends VisitorContext {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly observedAt: Date;
}

export class VisitorIdentityConflictError extends Error {
  override readonly name = "VisitorIdentityConflictError";

  constructor(visitorId: VisitorId) {
    super(`Visitor ${visitorId} is already assigned to another inbox`);
  }
}

export async function findInboxByPublicId(
  db: DrizzleD1Database,
  inboxId: InboxId,
): Promise<InboxContext | null> {
  const [result] = await db
    .select({
      workspaceId: workspaces.id,
      workspaceSlug: workspaces.slug,
      workspaceName: workspaces.name,
      productId: products.id,
      productSlug: products.slug,
      productName: products.name,
      inboxId: inboxes.id,
      inboxName: inboxes.name,
      defaultLocale: inboxes.defaultLocale,
    })
    .from(inboxes)
    .innerJoin(
      products,
      and(eq(products.id, inboxes.productId), eq(products.workspaceId, inboxes.workspaceId)),
    )
    .innerJoin(workspaces, eq(workspaces.id, inboxes.workspaceId))
    .where(
      and(eq(inboxes.id, inboxId), eq(inboxes.status, "active"), eq(workspaces.status, "active")),
    )
    .limit(1);

  return result ?? null;
}

export async function findCustomerAuthContext(
  db: DrizzleD1Database,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly inboxId: InboxId;
    readonly visitorId: VisitorId;
    readonly origin: string | null;
  },
): Promise<CustomerAuthContext | null> {
  let candidates: readonly string[] = [];
  if (input.origin !== null) {
    try {
      candidates = originAllowlistCandidates(input.origin);
    } catch {
      candidates = [];
    }
  }

  const originJoinCondition =
    candidates.length > 0
      ? and(
          eq(allowedOrigins.workspaceId, inboxes.workspaceId),
          eq(allowedOrigins.inboxId, inboxes.id),
          inArray(allowedOrigins.origin, candidates),
        )
      : sql`0`;

  const [row] = await db
    .select({
      workspaceId: workspaces.id,
      workspaceSlug: workspaces.slug,
      workspaceName: workspaces.name,
      productId: products.id,
      productSlug: products.slug,
      productName: products.name,
      inboxId: inboxes.id,
      inboxName: inboxes.name,
      defaultLocale: inboxes.defaultLocale,
      allowedOriginId: allowedOrigins.id,
      visitor: visitors,
      customerId: visitorCustomers.customerId,
    })
    .from(inboxes)
    .innerJoin(
      products,
      and(eq(products.id, inboxes.productId), eq(products.workspaceId, inboxes.workspaceId)),
    )
    .innerJoin(workspaces, eq(workspaces.id, inboxes.workspaceId))
    .leftJoin(allowedOrigins, originJoinCondition)
    .leftJoin(
      visitors,
      and(
        eq(visitors.id, input.visitorId),
        eq(visitors.workspaceId, inboxes.workspaceId),
        eq(visitors.inboxId, inboxes.id),
      ),
    )
    .leftJoin(
      visitorCustomers,
      and(
        eq(visitorCustomers.visitorId, visitors.id),
        eq(visitorCustomers.workspaceId, inboxes.workspaceId),
        eq(visitorCustomers.inboxId, inboxes.id),
      ),
    )
    .where(
      and(
        eq(inboxes.id, input.inboxId),
        eq(inboxes.workspaceId, input.workspaceId),
        eq(inboxes.status, "active"),
        eq(workspaces.status, "active"),
      ),
    )
    .limit(1);

  if (row === undefined) {
    return null;
  }

  return {
    inbox: {
      workspaceId: row.workspaceId,
      workspaceSlug: row.workspaceSlug,
      workspaceName: row.workspaceName,
      productId: row.productId,
      productSlug: row.productSlug,
      productName: row.productName,
      inboxId: row.inboxId,
      inboxName: row.inboxName,
      defaultLocale: row.defaultLocale,
    },
    originAllowed: row.allowedOriginId !== null,
    visitor: row.visitor,
    customerId: row.customerId,
  };
}

export async function isOriginAllowed(
  db: DrizzleD1Database,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly inboxId: InboxId;
    readonly origin: string;
  },
): Promise<boolean> {
  let candidates: readonly string[];

  try {
    candidates = originAllowlistCandidates(input.origin);
  } catch {
    return false;
  }

  const [match] = await db
    .select({ id: allowedOrigins.id })
    .from(allowedOrigins)
    .where(
      and(
        eq(allowedOrigins.workspaceId, input.workspaceId),
        eq(allowedOrigins.inboxId, input.inboxId),
        inArray(allowedOrigins.origin, candidates),
      ),
    )
    .limit(1);

  return match !== undefined;
}

export async function upsertVisitor(
  db: DrizzleD1Database,
  input: UpsertVisitorInput,
): Promise<VisitorRow> {
  const update = {
    updatedAt: input.observedAt,
    lastSeenAt: input.observedAt,
    ...(input.externalUserId !== undefined && {
      externalUserId: input.externalUserId,
    }),
    ...(input.email !== undefined && { email: input.email }),
    ...(input.posthogDistinctId !== undefined && {
      posthogDistinctId: input.posthogDistinctId,
    }),
    ...(input.locale !== undefined && { locale: input.locale }),
    ...(input.timezone !== undefined && { timezone: input.timezone }),
    ...(input.region !== undefined && { region: input.region }),
    ...(input.device !== undefined && { device: input.device }),
    ...(input.userAgent !== undefined && { userAgent: input.userAgent }),
    ...(input.metadata !== undefined && { metadata: input.metadata }),
  };

  const canonicalIdentityMatch = and(
    eq(visitors.id, input.id),
    eq(visitors.installationId, input.installationId),
  );

  await db.batch([
    db
      .insert(visitors)
      .values({
        id: input.id,
        workspaceId: input.workspaceId,
        inboxId: input.inboxId,
        installationId: input.installationId,
        externalUserId: input.externalUserId,
        email: input.email,
        posthogDistinctId: input.posthogDistinctId,
        locale: input.locale,
        timezone: input.timezone,
        region: input.region,
        userAgent: input.userAgent,
        device: input.device,
        metadata: input.metadata ?? {},
        createdAt: input.observedAt,
        updatedAt: input.observedAt,
        lastSeenAt: input.observedAt,
      })
      .onConflictDoNothing(),
    db
      .update(visitors)
      .set(update)
      .where(
        and(
          eq(visitors.workspaceId, input.workspaceId),
          eq(visitors.inboxId, input.inboxId),
          canonicalIdentityMatch,
        ),
      ),
  ]);

  const [visitor] = await db
    .select()
    .from(visitors)
    .where(
      and(
        eq(visitors.workspaceId, input.workspaceId),
        eq(visitors.inboxId, input.inboxId),
        eq(visitors.installationId, input.installationId),
      ),
    )
    .limit(1);

  if (!visitor || visitor.id !== input.id) {
    throw new VisitorIdentityConflictError(input.id);
  }

  return visitor;
}
