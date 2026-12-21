import {
  CreateClientSessionRequestV1Schema,
  SaveContactRequestV1Schema,
  type VisitorId,
} from "@respondkit/protocol";
import { Clock, DateTime, Effect } from "effect";

import {
  verifyCustomerIdentity,
  type VerifiedCustomerIdentity,
} from "../../domain/customer-identity";
import { createClientSessionId, deriveVisitorId } from "../../domain/identity";
import { createAnonymousSession, sessionLifetimeSeconds } from "../../domain/session";
import { Conflict, InvalidRequest, NotFound, Unauthorized } from "../errors";
import {
  WorkspacesRepo,
  type InboxContext,
  type VisitorCustomerLink,
} from "../repositories/workspaces";
import { RuntimeConfig } from "../services/runtime-config";
import {
  authenticateCustomer,
  requireAllowedOrigin,
  requireOwnedThread,
  type CustomerAuthHeaders,
} from "./customer-auth";
import { parseSchema, type RequestBody } from "./request-parsing";

const resolveVerifiedSessionIdentity = Effect.fn("resolveVerifiedSessionIdentity")(
  function* (input: {
    readonly inbox: InboxContext;
    readonly visitorId: VisitorId;
    readonly installationId: string;
    readonly identityToken: string | undefined;
    readonly requestUserId: string | undefined;
    readonly nowMs: number;
  }) {
    const config = yield* RuntimeConfig;
    const workspaces = yield* WorkspacesRepo;

    let identity: VerifiedCustomerIdentity | null = null;
    if (input.identityToken !== undefined) {
      const token = input.identityToken;
      identity = yield* Effect.promise(() =>
        verifyCustomerIdentity({
          token,
          inboxId: input.inbox.inboxId,
          signingKeys: config.identitySigningKeys,
          signingKey: config.identitySigningKeyForInbox(input.inbox.inboxId),
          now: Math.floor(input.nowMs / 1_000),
        }),
      );
      if (identity === null) {
        return yield* new Unauthorized({
          message: "The product identity assertion is invalid or expired",
        });
      }
    }

    if (identity && input.requestUserId !== undefined && input.requestUserId !== identity.sub) {
      return yield* new InvalidRequest({
        message: "Customer context does not match the verified account",
      });
    }

    const existingLink = yield* workspaces.findVisitorCustomer(input.visitorId);
    if (existingLink && existingLink.userId !== identity?.sub) {
      return yield* new Conflict({ message: "Start a fresh browser visitor for this account" });
    }
    if (identity === null) {
      return {
        identity: null as VerifiedCustomerIdentity | null,
        link: null as VisitorCustomerLink | null,
      };
    }

    const observedAt = DateTime.toDateUtc(DateTime.makeUnsafe(input.nowMs));
    yield* workspaces.upsertVisitor({
      id: input.visitorId,
      installationId: input.installationId,
      workspaceId: input.inbox.workspaceId,
      inboxId: input.inbox.inboxId,
      observedAt,
    });
    const link = yield* workspaces.linkVisitorCustomer({
      workspaceId: input.inbox.workspaceId,
      inboxId: input.inbox.inboxId,
      visitorId: input.visitorId,
      userId: identity.sub,
      now: observedAt,
    });
    if (link === null) {
      return yield* new Conflict({ message: "This visitor is already linked to another account" });
    }
    return { identity, link };
  },
);

export const createClientSession = Effect.fn("createClientSession")(function* (input: {
  readonly body: RequestBody;
  readonly origin: string | undefined;
  readonly userAgent: string | undefined;
  readonly observedRegion: string | undefined;
}) {
  const request = yield* parseSchema(CreateClientSessionRequestV1Schema, yield* input.body);
  const workspaces = yield* WorkspacesRepo;
  const inbox = yield* workspaces.findInboxByPublicId(request.inboxId);
  if (inbox === null) {
    return yield* new NotFound({ message: "The requested support inbox was not found" });
  }
  yield* requireAllowedOrigin(inbox, input.origin);

  const visitorId = yield* Effect.promise(() =>
    deriveVisitorId({
      workspaceId: inbox.workspaceId,
      inboxId: inbox.inboxId,
      installationId: request.installationId,
    }),
  );
  const nowMs = yield* Clock.currentTimeMillis;
  const { identity, link } = yield* resolveVerifiedSessionIdentity({
    inbox,
    visitorId,
    installationId: request.installationId,
    identityToken: request.identityToken,
    requestUserId: request.context?.userId,
    nowMs,
  });

  const requestContext = request.context ?? {};
  const observedAt = DateTime.toDateUtc(DateTime.makeUnsafe(nowMs));
  const visitor = yield* workspaces.upsertVisitor({
    id: visitorId,
    installationId: request.installationId,
    workspaceId: inbox.workspaceId,
    inboxId: inbox.inboxId,
    observedAt,
    externalUserId: identity?.sub ?? requestContext.userId,
    email: identity?.email ?? requestContext.email,
    posthogDistinctId: requestContext.posthogDistinctId,
    locale: requestContext.locale,
    timezone: requestContext.timezone,
    region: input.observedRegion,
    device: requestContext.device,
    userAgent: input.userAgent?.slice(0, 1_024),
    metadata: requestContext.metadata,
  });
  yield* workspaces.recordVisitorAliases({
    visitorId,
    context: {
      ...requestContext,
      ...(identity === null ? {} : { userId: identity.sub }),
    },
    now: observedAt,
  });

  const config = yield* RuntimeConfig;
  const lifetimeSeconds = sessionLifetimeSeconds(identity, config.sessionTtlSeconds, nowMs);
  const session = yield* Effect.promise(() =>
    createAnonymousSession({
      signingKey: config.sessionSigningKey,
      sessionId: createClientSessionId(),
      workspaceId: inbox.workspaceId,
      inboxId: inbox.inboxId,
      visitorId: visitor.id,
      sessionVersion: visitor.sessionVersion,
      now: observedAt,
      ...(link === null ? {} : { customerId: link.customerId }),
      ...(lifetimeSeconds === undefined ? {} : { lifetimeSeconds }),
    }),
  );

  return {
    session: {
      id: session.claims.sessionId,
      token: session.token,
      visitorId: session.claims.visitorId,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(session.claims.expiresAt * 1_000)),
    },
  };
});

export const getClientContact = Effect.fn("getClientContact")(function* (
  headers: CustomerAuthHeaders,
) {
  const auth = yield* authenticateCustomer(headers);
  return auth.visitor.email ? { email: auth.visitor.email } : {};
});

export const saveClientContact = Effect.fn("saveClientContact")(function* (
  headers: CustomerAuthHeaders,
  body: RequestBody,
) {
  const auth = yield* authenticateCustomer(headers);
  const request = yield* parseSchema(SaveContactRequestV1Schema, yield* body);
  const thread = request.threadId ? yield* requireOwnedThread(auth, request.threadId) : null;
  const visitorIds = [...new Set([auth.visitor.id, ...(thread ? [thread.visitorId] : [])])];
  const workspaces = yield* WorkspacesRepo;
  const nowMs = yield* Clock.currentTimeMillis;
  yield* workspaces.updateVisitorsEmail({
    workspaceId: auth.inbox.workspaceId,
    inboxId: auth.inbox.inboxId,
    visitorIds,
    email: request.email,
    updatedAtMs: nowMs,
  });
  return { email: request.email };
});

export const logoutClient = Effect.fn("logoutClient")(function* (headers: CustomerAuthHeaders) {
  const auth = yield* authenticateCustomer(headers);
  const workspaces = yield* WorkspacesRepo;
  yield* workspaces.revokeVisitorSessions(auth.visitor.id, auth.visitor.sessionVersion);
  return { ok: true as const };
});
