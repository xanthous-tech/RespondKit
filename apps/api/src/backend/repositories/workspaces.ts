import type { CustomerContextV1, InboxId, VisitorId, WorkspaceId } from "@respondkit/protocol";
import { and, eq, inArray, sql } from "drizzle-orm";
import { Context, Effect, Layer } from "effect";

import {
  emailConfigurationSchema,
  originAllowlistCandidates,
  type EmailConfiguration,
  type VisitorContext,
} from "../../domain/config";
import { deriveCustomerId } from "../../domain/identity";
import { Conflict, StorageError } from "../errors";
import {
  allowedOrigins,
  customers,
  inboxes,
  products,
  visitorAliases,
  visitorCustomers,
  visitors,
  workspaces,
  type VisitorRow,
} from "../schema/workspaces";
import { Db } from "../services/db";

export type { VisitorRow };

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

export interface VisitorCustomerLink {
  readonly visitorId: VisitorId;
  readonly customerId: string;
  readonly userId: string;
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
}

export interface UpsertVisitorInput extends VisitorContext {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly observedAt: Date;
}

function safeOriginCandidates(origin: string | null): readonly string[] {
  if (origin === null) {
    return [];
  }
  try {
    return originAllowlistCandidates(origin);
  } catch {
    return [];
  }
}

function parseJsonSafe(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export class WorkspacesRepo extends Context.Service<
  WorkspacesRepo,
  {
    readonly findInboxByPublicId: (
      inboxId: InboxId,
    ) => Effect.Effect<InboxContext | null, StorageError>;
    readonly findCustomerAuthContext: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly visitorId: VisitorId;
      readonly origin: string | null;
    }) => Effect.Effect<CustomerAuthContext | null, StorageError>;
    readonly isOriginAllowed: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly origin: string;
    }) => Effect.Effect<boolean, StorageError>;
    readonly upsertVisitor: (
      input: UpsertVisitorInput,
    ) => Effect.Effect<VisitorRow, StorageError | Conflict>;
    readonly findVisitorCustomer: (
      visitorId: VisitorId,
    ) => Effect.Effect<VisitorCustomerLink | null, StorageError>;
    readonly linkVisitorCustomer: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly visitorId: VisitorId;
      readonly userId: string;
      readonly now: Date;
    }) => Effect.Effect<VisitorCustomerLink | null, StorageError>;
    readonly recordVisitorAliases: (input: {
      readonly visitorId: VisitorId;
      readonly context: CustomerContextV1 | undefined;
      readonly now: Date;
    }) => Effect.Effect<void, StorageError>;
    readonly revokeVisitorSessions: (
      visitorId: VisitorId,
      sessionVersion: number,
    ) => Effect.Effect<void, StorageError>;
    readonly updateVisitorsEmail: (input: {
      readonly workspaceId: WorkspaceId;
      readonly inboxId: InboxId;
      readonly visitorIds: readonly VisitorId[];
      readonly email: string;
      readonly updatedAtMs: number;
    }) => Effect.Effect<void, StorageError>;
    readonly findInboxEmailConfig: (
      inboxId: InboxId,
    ) => Effect.Effect<EmailConfiguration | null, StorageError>;
    readonly findVisitorWithVerifiedUser: (
      visitorId: VisitorId,
    ) => Effect.Effect<
      { readonly visitor: VisitorRow; readonly verifiedUserId: string | null } | null,
      StorageError
    >;
  }
>()("respondkit/WorkspacesRepo") {
  static layer = Layer.effect(
    WorkspacesRepo,
    Effect.gen(function* () {
      const db = yield* Db;

      const findInboxByPublicId = Effect.fn("WorkspacesRepo.findInboxByPublicId")(function* (
        inboxId: InboxId,
      ) {
        const [result] = yield* db.query("workspaces.findInboxByPublicId", (client) =>
          client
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
              and(
                eq(products.id, inboxes.productId),
                eq(products.workspaceId, inboxes.workspaceId),
              ),
            )
            .innerJoin(workspaces, eq(workspaces.id, inboxes.workspaceId))
            .where(
              and(
                eq(inboxes.id, inboxId),
                eq(inboxes.status, "active"),
                eq(workspaces.status, "active"),
              ),
            )
            .limit(1),
        );
        return result ?? null;
      });

      const findCustomerAuthContext = Effect.fn("WorkspacesRepo.findCustomerAuthContext")(
        function* (input: {
          readonly workspaceId: WorkspaceId;
          readonly inboxId: InboxId;
          readonly visitorId: VisitorId;
          readonly origin: string | null;
        }) {
          const candidates = safeOriginCandidates(input.origin);
          const originJoinCondition =
            candidates.length > 0
              ? and(
                  eq(allowedOrigins.workspaceId, inboxes.workspaceId),
                  eq(allowedOrigins.inboxId, inboxes.id),
                  inArray(allowedOrigins.origin, candidates),
                )
              : sql`0`;

          const [row] = yield* db.query("workspaces.findCustomerAuthContext", (client) =>
            client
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
                and(
                  eq(products.id, inboxes.productId),
                  eq(products.workspaceId, inboxes.workspaceId),
                ),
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
              .limit(1),
          );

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
        },
      );

      const isOriginAllowed = Effect.fn("WorkspacesRepo.isOriginAllowed")(function* (input: {
        readonly workspaceId: WorkspaceId;
        readonly inboxId: InboxId;
        readonly origin: string;
      }) {
        const candidates = safeOriginCandidates(input.origin);
        if (candidates.length === 0) {
          return false;
        }
        const [match] = yield* db.query("workspaces.isOriginAllowed", (client) =>
          client
            .select({ id: allowedOrigins.id })
            .from(allowedOrigins)
            .where(
              and(
                eq(allowedOrigins.workspaceId, input.workspaceId),
                eq(allowedOrigins.inboxId, input.inboxId),
                inArray(allowedOrigins.origin, candidates),
              ),
            )
            .limit(1),
        );
        return match !== undefined;
      });

      const upsertVisitor = Effect.fn("WorkspacesRepo.upsertVisitor")(function* (
        input: UpsertVisitorInput,
      ) {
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

        yield* db.batch("workspaces.upsertVisitor", (client) => [
          client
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
          client
            .update(visitors)
            .set(update)
            .where(
              and(
                eq(visitors.workspaceId, input.workspaceId),
                eq(visitors.inboxId, input.inboxId),
                eq(visitors.id, input.id),
                eq(visitors.installationId, input.installationId),
              ),
            ),
        ]);

        const [visitor] = yield* db.query("workspaces.findVisitorByInstallation", (client) =>
          client
            .select()
            .from(visitors)
            .where(
              and(
                eq(visitors.workspaceId, input.workspaceId),
                eq(visitors.inboxId, input.inboxId),
                eq(visitors.installationId, input.installationId),
              ),
            )
            .limit(1),
        );

        if (!visitor || visitor.id !== input.id) {
          return yield* new Conflict({
            message: "Visitor identity is already assigned to another inbox",
          });
        }
        return visitor;
      });

      const findVisitorCustomer = Effect.fn("WorkspacesRepo.findVisitorCustomer")(function* (
        visitorId: VisitorId,
      ) {
        const [link] = yield* db.query("workspaces.findVisitorCustomer", (client) =>
          client
            .select({
              visitorId: visitorCustomers.visitorId,
              customerId: visitorCustomers.customerId,
              userId: customers.userId,
              workspaceId: visitorCustomers.workspaceId,
              inboxId: visitorCustomers.inboxId,
            })
            .from(visitorCustomers)
            .innerJoin(customers, eq(customers.id, visitorCustomers.customerId))
            .where(eq(visitorCustomers.visitorId, visitorId))
            .limit(1),
        );
        return link ?? null;
      });

      const linkVisitorCustomer = Effect.fn("WorkspacesRepo.linkVisitorCustomer")(
        function* (input: {
          readonly workspaceId: WorkspaceId;
          readonly inboxId: InboxId;
          readonly visitorId: VisitorId;
          readonly userId: string;
          readonly now: Date;
        }) {
          const customerId = yield* Effect.promise(() => deriveCustomerId(input));
          yield* db.batch("workspaces.linkVisitorCustomer", (client) => [
            client
              .insert(customers)
              .values({
                id: customerId,
                workspaceId: input.workspaceId,
                inboxId: input.inboxId,
                userId: input.userId,
                createdAt: input.now,
              })
              .onConflictDoNothing(),
            client
              .insert(visitorCustomers)
              .values({
                visitorId: input.visitorId,
                customerId,
                workspaceId: input.workspaceId,
                inboxId: input.inboxId,
                linkedAt: input.now,
              })
              .onConflictDoNothing(),
          ]);
          const link = yield* findVisitorCustomer(input.visitorId);
          return link?.customerId === customerId ? link : null;
        },
      );

      const recordVisitorAliases = Effect.fn("WorkspacesRepo.recordVisitorAliases")(
        function* (input: {
          readonly visitorId: VisitorId;
          readonly context: CustomerContextV1 | undefined;
          readonly now: Date;
        }) {
          const entries = (
            [
              ["app_user_id", input.context?.userId],
              ["posthog_distinct_id", input.context?.posthogDistinctId],
              ["posthog_session_id", input.context?.posthogSessionId],
            ] as const
          ).filter(
            (entry): entry is readonly [(typeof entry)[0], string] => entry[1] !== undefined,
          );

          for (const [kind, value] of entries) {
            yield* db.query("workspaces.recordVisitorAlias", (client) =>
              client
                .insert(visitorAliases)
                .values({
                  id: crypto.randomUUID(),
                  visitorId: input.visitorId,
                  kind,
                  value,
                  firstSeenAt: input.now,
                  lastSeenAt: input.now,
                })
                .onConflictDoUpdate({
                  target: [visitorAliases.visitorId, visitorAliases.kind, visitorAliases.value],
                  set: { lastSeenAt: input.now },
                }),
            );
          }
        },
      );

      const revokeVisitorSessions = Effect.fn("WorkspacesRepo.revokeVisitorSessions")(function* (
        visitorId: VisitorId,
        sessionVersion: number,
      ) {
        yield* db.query("workspaces.revokeVisitorSessions", (client) =>
          client
            .update(visitors)
            .set({ sessionVersion: sql`${visitors.sessionVersion} + 1` })
            .where(and(eq(visitors.id, visitorId), eq(visitors.sessionVersion, sessionVersion))),
        );
      });

      const updateVisitorsEmail = Effect.fn("WorkspacesRepo.updateVisitorsEmail")(
        function* (input: {
          readonly workspaceId: WorkspaceId;
          readonly inboxId: InboxId;
          readonly visitorIds: readonly VisitorId[];
          readonly email: string;
          readonly updatedAtMs: number;
        }) {
          if (input.visitorIds.length === 0) {
            return;
          }
          yield* db.rawBatch(
            "workspaces.updateVisitorsEmail",
            input.visitorIds.map((id) => ({
              sql: "UPDATE visitor SET email = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND inbox_id = ?",
              params: [input.email, input.updatedAtMs, id, input.workspaceId, input.inboxId],
            })),
          );
        },
      );

      const findInboxEmailConfig = Effect.fn("WorkspacesRepo.findInboxEmailConfig")(function* (
        inboxId: InboxId,
      ) {
        const row = yield* db.rawFirst<{ readonly email_config: string | null }>(
          "workspaces.findInboxEmailConfig",
          {
            sql: "SELECT email_config FROM inbox WHERE id = ? AND status = 'active'",
            params: [inboxId],
          },
        );
        if (!row?.email_config) {
          return null;
        }
        const parsed = emailConfigurationSchema.safeParse(parseJsonSafe(row.email_config));
        if (!parsed.success) {
          return yield* new StorageError({
            operation: "workspaces.parseEmailConfig",
            cause: parsed.error,
          });
        }
        return parsed.data;
      });

      const findVisitorWithVerifiedUser = Effect.fn("WorkspacesRepo.findVisitorWithVerifiedUser")(
        function* (visitorId: VisitorId) {
          const [row] = yield* db.query("workspaces.findVisitorWithVerifiedUser", (client) =>
            client
              .select({
                visitor: visitors,
                verifiedUserId: customers.userId,
              })
              .from(visitors)
              .leftJoin(visitorCustomers, eq(visitorCustomers.visitorId, visitors.id))
              .leftJoin(customers, eq(customers.id, visitorCustomers.customerId))
              .where(eq(visitors.id, visitorId))
              .limit(1),
          );
          return row ?? null;
        },
      );

      return {
        findInboxByPublicId,
        findCustomerAuthContext,
        isOriginAllowed,
        upsertVisitor,
        findVisitorCustomer,
        linkVisitorCustomer,
        recordVisitorAliases,
        revokeVisitorSessions,
        updateVisitorsEmail,
        findInboxEmailConfig,
        findVisitorWithVerifiedUser,
      };
    }),
  );
}
