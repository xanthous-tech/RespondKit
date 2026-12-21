import type { ThreadId } from "@respondkit/protocol";
import { DateTime, Effect } from "effect";

import { parseOptionalOrigin } from "../../domain/config";
import {
  readBearerToken,
  verifyAnonymousSession,
  type AnonymousSessionClaims,
} from "../../domain/session";
import { Forbidden, NotFound, Unauthorized } from "../errors";
import { ConversationsRepo, type ThreadRow } from "../repositories/conversations";
import { WorkspacesRepo, type InboxContext, type VisitorRow } from "../repositories/workspaces";
import { RequestCors } from "../services/request-cors";
import { RuntimeConfig } from "../services/runtime-config";

export interface CustomerAuthHeaders {
  readonly authorization: string | undefined;
  readonly origin: string | undefined;
}

export interface CustomerRequestAuth {
  readonly claims: AnonymousSessionClaims;
  readonly inbox: InboxContext;
  readonly visitor: VisitorRow;
}

export const requireValidOrigin = Effect.fn("requireValidOrigin")(function* (
  originHeader: string | undefined,
) {
  const parsed = parseOptionalOrigin(originHeader);
  if (parsed.kind === "missing") {
    return yield* new Forbidden({ message: "An Origin header is required" });
  }
  if (parsed.kind === "invalid") {
    return yield* new Forbidden({ message: "The request Origin is invalid" });
  }
  return parsed.origin;
});

export const handleCorsPreflight = Effect.fn("handleCorsPreflight")(function* (
  originHeader: string | undefined,
) {
  const origin = yield* requireValidOrigin(originHeader);
  const cors = yield* RequestCors;
  yield* cors.setAllowedOrigin(origin);
});

export const requireAllowedOrigin = Effect.fn("requireAllowedOrigin")(function* (
  inbox: Pick<InboxContext, "inboxId" | "workspaceId">,
  originHeader: string | undefined,
) {
  const origin = yield* requireValidOrigin(originHeader);
  const workspaces = yield* WorkspacesRepo;
  const allowed = yield* workspaces.isOriginAllowed({
    workspaceId: inbox.workspaceId,
    inboxId: inbox.inboxId,
    origin,
  });
  if (!allowed) {
    return yield* new Forbidden({ message: "This Origin is not allowed for the inbox" });
  }
  const cors = yield* RequestCors;
  yield* cors.setAllowedOrigin(origin);
  return origin;
});

export const authenticateCustomer = Effect.fn("authenticateCustomer")(function* (
  headers: CustomerAuthHeaders,
) {
  const token = readBearerToken(headers.authorization);
  if (token === null) {
    return yield* new Unauthorized({ message: "A valid customer session is required" });
  }
  const config = yield* RuntimeConfig;
  const now = yield* DateTime.nowAsDate;
  const claims = yield* Effect.promise(() =>
    verifyAnonymousSession({
      signingKey: config.sessionSigningKey,
      token,
      now,
    }),
  );
  if (claims === null) {
    return yield* new Unauthorized({ message: "The customer session is invalid or expired" });
  }

  const parsedOrigin = parseOptionalOrigin(headers.origin);
  const workspaces = yield* WorkspacesRepo;
  const authContext = yield* workspaces.findCustomerAuthContext({
    workspaceId: claims.workspaceId,
    inboxId: claims.inboxId,
    visitorId: claims.visitorId,
    origin: parsedOrigin.kind === "ok" ? parsedOrigin.origin : null,
  });
  if (authContext === null) {
    return yield* new Unauthorized({ message: "The customer inbox is unavailable" });
  }
  if (parsedOrigin.kind === "missing") {
    return yield* new Forbidden({ message: "An Origin header is required" });
  }
  if (parsedOrigin.kind === "invalid") {
    return yield* new Forbidden({ message: "The request Origin is invalid" });
  }
  if (!authContext.originAllowed) {
    return yield* new Forbidden({ message: "This Origin is not allowed for the inbox" });
  }
  const cors = yield* RequestCors;
  yield* cors.setAllowedOrigin(parsedOrigin.origin);

  if (authContext.visitor === null) {
    return yield* new Unauthorized({ message: "The customer profile is unavailable" });
  }
  if (
    (claims.sessionVersion ?? 0) !== authContext.visitor.sessionVersion ||
    (authContext.customerId ?? undefined) !== claims.customerId
  ) {
    return yield* new Unauthorized({ message: "The customer session must be renewed" });
  }
  return {
    claims,
    inbox: authContext.inbox,
    visitor: authContext.visitor,
  } satisfies CustomerRequestAuth;
});

export const requireOwnedThread = Effect.fn("requireOwnedThread")(function* (
  auth: CustomerRequestAuth,
  threadId: ThreadId,
) {
  const conversations = yield* ConversationsRepo;
  const thread = yield* conversations.findOwnedThread({
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    threadId,
    visitorId: auth.claims.visitorId,
    ...(auth.claims.customerId === undefined ? {} : { customerId: auth.claims.customerId }),
  });
  if (thread === null) {
    return yield* new NotFound({ message: "The support thread was not found" });
  }
  return thread satisfies ThreadRow;
});
