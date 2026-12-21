import {
  acknowledgeCustomerRead,
  createCustomerMessage,
  createThread,
  findCustomerMessageByClientId,
  findOwnedThread,
  listCustomerMessages,
  listCustomerThreads,
  listCustomerThreadStatuses,
  recoverCustomerMessage,
  toCustomerMessageV1,
  toCustomerThreadV1,
  type MessageRow,
  type ThreadRow,
} from "@respondkit/conversations";
import {
  ApiErrorResponseV1Schema,
  CreateClientSessionRequestV1Schema,
  CreateThreadRequestV1Schema,
  ListMessagesQueryV1Schema,
  MarkThreadReadRequestV1Schema,
  SaveContactRequestV1Schema,
  SendMessageRequestV1Schema,
  deriveCustomerMessageIdentity,
  type ApiErrorCode,
  type AttachmentV1,
  type MessageAcceptanceV1,
} from "@respondkit/protocol";
import {
  findCustomerAuthContext,
  findInboxByPublicId,
  findVisitorCustomer,
  isOriginAllowed,
  linkVisitorCustomer,
  normalizeOrigin,
  recordVisitorAliases,
  revokeVisitorSessions,
  upsertVisitor,
  type InboxContext,
  type VisitorRow,
} from "@respondkit/workspaces";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import { createAgentApp } from "./agent-api";
import { claimAttachments, registerAttachmentRoutes } from "./attachments";
import { verifyCustomerIdentity } from "./customer-identity";
import { createDatabase } from "./db";
import { registerEmailFileRoutes } from "./email-content";
import type { Env } from "./env";
import { createClientSessionId, deriveThreadId, deriveVisitorId } from "./identity";
import {
  createAnonymousSession,
  readBearerToken,
  verifyAnonymousSession,
  type AnonymousSessionClaims,
} from "./session";

type ApiStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500 | 503;
type ApiVariables = { corsOrigin?: string };
type ApiContext = Context<{ Bindings: Env; Variables: ApiVariables }>;

class ApiHttpError extends Error {
  constructor(
    readonly status: ApiStatus,
    readonly code: ApiErrorCode,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }
}

function applyCorsHeaders(context: ApiContext): void {
  const origin = context.get("corsOrigin");
  if (origin === undefined) {
    return;
  }
  context.header("access-control-allow-origin", origin);
  context.header("access-control-allow-headers", "authorization, content-type");
  context.header("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
  context.header("access-control-max-age", "86400");
  context.header("vary", "Origin");
}

function apiError(context: ApiContext, error: ApiHttpError) {
  return context.json(
    ApiErrorResponseV1Schema.parse({
      error: {
        code: error.code,
        message: error.message,
        retryable: error.retryable,
      },
    }),
    error.status,
  );
}

function httpExceptionCode(status: number, agentRequest: boolean): ApiErrorCode {
  if (agentRequest && status === 401) {
    return "unauthorized";
  }
  if (agentRequest && status === 403) {
    return "forbidden";
  }
  if (agentRequest && status === 429) {
    return "rate_limited";
  }
  if (status === 404) {
    return "not_found";
  }
  if (status === 409) {
    return "conflict";
  }
  if (status === 503) {
    return "unavailable";
  }
  return "invalid_request";
}

type ParsedOrigin =
  | { readonly kind: "ok"; readonly origin: string }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid" };

function parseOptionalOrigin(context: ApiContext): ParsedOrigin {
  const value = context.req.header("origin");
  if (value === undefined) {
    return { kind: "missing" };
  }
  try {
    return { kind: "ok", origin: normalizeOrigin(value) };
  } catch {
    return { kind: "invalid" };
  }
}

function requestOrigin(context: ApiContext): string {
  const parsed = parseOptionalOrigin(context);
  if (parsed.kind === "missing") {
    throw new ApiHttpError(403, "forbidden", "An Origin header is required");
  }
  if (parsed.kind === "invalid") {
    throw new ApiHttpError(403, "forbidden", "The request Origin is invalid");
  }
  return parsed.origin;
}

async function requireAllowedOrigin(
  context: ApiContext,
  inbox: Pick<InboxContext, "inboxId" | "workspaceId">,
): Promise<string> {
  const origin = requestOrigin(context);
  const allowed = await isOriginAllowed(createDatabase(context.env.DB), {
    workspaceId: inbox.workspaceId,
    inboxId: inbox.inboxId,
    origin,
  });
  if (!allowed) {
    throw new ApiHttpError(403, "forbidden", "This Origin is not allowed for the inbox");
  }
  context.set("corsOrigin", origin);
  return origin;
}

interface CustomerRequestAuth {
  readonly claims: AnonymousSessionClaims;
  readonly inbox: InboxContext;
  readonly visitor: VisitorRow;
}

async function authenticateCustomer(context: ApiContext): Promise<CustomerRequestAuth> {
  const token = readBearerToken(context.req.header("authorization"));
  if (token === null) {
    throw new ApiHttpError(401, "unauthorized", "A valid customer session is required");
  }
  const claims = await verifyAnonymousSession({
    signingKey: context.env.SESSION_SIGNING_KEY,
    token,
  });
  if (claims === null) {
    throw new ApiHttpError(401, "unauthorized", "The customer session is invalid or expired");
  }

  const parsedOrigin = parseOptionalOrigin(context);
  const authContext = await findCustomerAuthContext(createDatabase(context.env.DB), {
    workspaceId: claims.workspaceId,
    inboxId: claims.inboxId,
    visitorId: claims.visitorId,
    origin: parsedOrigin.kind === "ok" ? parsedOrigin.origin : null,
  });
  if (authContext === null) {
    throw new ApiHttpError(401, "unauthorized", "The customer inbox is unavailable");
  }
  if (parsedOrigin.kind === "missing") {
    throw new ApiHttpError(403, "forbidden", "An Origin header is required");
  }
  if (parsedOrigin.kind === "invalid") {
    throw new ApiHttpError(403, "forbidden", "The request Origin is invalid");
  }
  if (!authContext.originAllowed) {
    throw new ApiHttpError(403, "forbidden", "This Origin is not allowed for the inbox");
  }
  context.set("corsOrigin", parsedOrigin.origin);
  if (authContext.visitor === null) {
    throw new ApiHttpError(401, "unauthorized", "The customer profile is unavailable");
  }
  if (
    (claims.sessionVersion ?? 0) !== authContext.visitor.sessionVersion ||
    (authContext.customerId ?? undefined) !== claims.customerId
  ) {
    throw new ApiHttpError(401, "unauthorized", "The customer session must be renewed");
  }
  return { claims, inbox: authContext.inbox, visitor: authContext.visitor };
}

async function requireOwnedThread(
  context: ApiContext,
  auth: CustomerRequestAuth,
  threadId: string,
): Promise<ThreadRow> {
  const thread = await findOwnedThread(createDatabase(context.env.DB), {
    workspaceId: auth.claims.workspaceId,
    inboxId: auth.claims.inboxId,
    threadId,
    visitorId: auth.claims.visitorId,
    ...(auth.claims.customerId === undefined ? {} : { customerId: auth.claims.customerId }),
  });
  if (thread === null) {
    throw new ApiHttpError(404, "not_found", "The support thread was not found");
  }
  return thread;
}

function messageAcceptance(message: MessageRow): MessageAcceptanceV1 {
  if (message.clientMessageId === null) {
    throw new ApiHttpError(500, "internal_error", "Customer message identity is missing");
  }
  if (message.processingStatus === "failed") {
    return {
      messageId: message.id,
      clientMessageId: message.clientMessageId,
      status: "failed",
      ...(message.failureCode === null ? {} : { failureCode: message.failureCode }),
      message: toCustomerMessageV1(message),
    };
  }
  if (message.processingStatus === "succeeded") {
    return {
      messageId: message.id,
      clientMessageId: message.clientMessageId,
      status: "available",
      message: toCustomerMessageV1(message),
    };
  }
  return {
    messageId: message.id,
    clientMessageId: message.clientMessageId,
    status: "processing",
    message: toCustomerMessageV1(message),
  };
}

function parseListQuery(context: ApiContext) {
  const after = context.req.query("after");
  const rawLimit = context.req.query("limit");
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  return ListMessagesQueryV1Schema.parse({
    ...(after === undefined ? {} : { after }),
    ...(limit === undefined ? {} : { limit }),
  });
}

async function parseRequestJson(context: ApiContext): Promise<unknown> {
  try {
    return await context.req.json();
  } catch {
    throw new ApiHttpError(400, "invalid_request", "The request body must be valid JSON");
  }
}

function sessionLifetimeSeconds(
  identity: { readonly exp: number } | null,
  configuredTtl: string | undefined,
): number | undefined {
  if (identity !== null) {
    return identity.exp - Math.floor(Date.now() / 1000);
  }
  if (configuredTtl !== undefined) {
    return Number(configuredTtl);
  }
  return undefined;
}

async function resolveVerifiedSessionIdentity(input: {
  readonly context: ApiContext;
  readonly db: ReturnType<typeof createDatabase>;
  readonly inbox: InboxContext;
  readonly visitorId: VisitorRow["id"];
  readonly installationId: string;
  readonly identityToken: string | undefined;
  readonly requestUserId: string | undefined;
}) {
  const identity =
    input.identityToken === undefined
      ? null
      : await verifyCustomerIdentity({
          token: input.identityToken,
          inboxId: input.inbox.inboxId,
          signingKeys: input.context.env.IDENTITY_SIGNING_KEYS,
          signingKey: input.context.env[`IDENTITY_SIGNING_KEY_${input.inbox.inboxId}`],
        });
  if (input.identityToken !== undefined && identity === null) {
    throw new ApiHttpError(
      401,
      "unauthorized",
      "The product identity assertion is invalid or expired",
    );
  }
  if (identity && input.requestUserId !== undefined && input.requestUserId !== identity.sub) {
    throw new ApiHttpError(
      400,
      "invalid_request",
      "Customer context does not match the verified account",
    );
  }
  const existingLink = await findVisitorCustomer(input.db, input.visitorId);
  if (existingLink && existingLink.userId !== identity?.sub) {
    throw new ApiHttpError(409, "conflict", "Start a fresh browser visitor for this account");
  }
  if (identity === null) {
    return { identity: null, link: null };
  }
  await upsertVisitor(input.db, {
    id: input.visitorId,
    installationId: input.installationId,
    workspaceId: input.inbox.workspaceId,
    inboxId: input.inbox.inboxId,
    observedAt: new Date(),
  });
  const link = await linkVisitorCustomer(input.db, {
    workspaceId: input.inbox.workspaceId,
    inboxId: input.inbox.inboxId,
    visitorId: input.visitorId,
    userId: identity.sub,
  });
  if (link === null) {
    throw new ApiHttpError(409, "conflict", "This visitor is already linked to another account");
  }
  return { identity, link };
}

export function createHttpApp() {
  const app = new Hono<{ Bindings: Env; Variables: ApiVariables }>();

  app.use("*", async (context, next) => {
    try {
      await next();
    } finally {
      applyCorsHeaders(context);
    }
  });

  app.onError((error, context) => {
    const agentRequest = context.req.path.startsWith("/v1/agent/");
    if (error instanceof HTTPException) {
      return apiError(
        context,
        new ApiHttpError(
          error.status as ApiStatus,
          httpExceptionCode(error.status, agentRequest),
          error.message,
        ),
      );
    }
    if (error instanceof ApiHttpError) {
      return apiError(context, error);
    }
    if (error instanceof z.ZodError) {
      return apiError(
        context,
        new ApiHttpError(400, "invalid_request", "The request payload is invalid"),
      );
    }
    console.error("Unhandled RespondKit API error", error);
    return apiError(
      context,
      new ApiHttpError(500, "internal_error", "RespondKit could not process the request", true),
    );
  });

  app.route("/v1/agent", createAgentApp());
  registerEmailFileRoutes(app);
  registerAttachmentRoutes(app, async (c) => (await authenticateCustomer(c)).claims);

  app.options("/v1/*", (context) => {
    const origin = requestOrigin(context);
    context.set("corsOrigin", origin);
    return context.body(null, 204);
  });

  app.get("/health", (context) =>
    context.json({
      ok: true,
      service: "respondkit-api",
    }),
  );

  app.post("/v1/client/sessions", async (context) => {
    const request = CreateClientSessionRequestV1Schema.parse(await parseRequestJson(context));
    const db = createDatabase(context.env.DB);
    const inbox = await findInboxByPublicId(db, request.inboxId);
    if (inbox === null) {
      throw new ApiHttpError(404, "not_found", "The requested support inbox was not found");
    }
    await requireAllowedOrigin(context, inbox);

    const visitorId = await deriveVisitorId({
      workspaceId: inbox.workspaceId,
      inboxId: inbox.inboxId,
      installationId: request.installationId,
    });
    const { identity, link } = await resolveVerifiedSessionIdentity({
      context,
      db,
      inbox,
      visitorId,
      installationId: request.installationId,
      identityToken: request.identityToken,
      requestUserId: request.context?.userId,
    });
    const rawRequest = context.req.raw as Request & {
      readonly cf?: { readonly country?: string; readonly region?: string };
    };
    const requestContext = request.context ?? {};
    const observedRegion = rawRequest.cf?.country ?? rawRequest.cf?.region;
    const visitor = await upsertVisitor(db, {
      id: visitorId,
      installationId: request.installationId,
      workspaceId: inbox.workspaceId,
      inboxId: inbox.inboxId,
      observedAt: new Date(),
      externalUserId: identity?.sub ?? requestContext.userId,
      email: identity?.email ?? requestContext.email,
      posthogDistinctId: requestContext.posthogDistinctId,
      locale: requestContext.locale,
      timezone: requestContext.timezone,
      region: observedRegion,
      device: requestContext.device,
      userAgent: context.req.header("user-agent")?.slice(0, 1_024),
      metadata: requestContext.metadata,
    });
    await recordVisitorAliases(db, visitorId, {
      ...requestContext,
      ...(identity === null ? {} : { userId: identity.sub }),
    });
    const lifetimeSeconds = sessionLifetimeSeconds(identity, context.env.SESSION_TTL_SECONDS);
    const session = await createAnonymousSession({
      signingKey: context.env.SESSION_SIGNING_KEY,
      sessionId: createClientSessionId(),
      workspaceId: inbox.workspaceId,
      inboxId: inbox.inboxId,
      visitorId: visitor.id,
      sessionVersion: visitor.sessionVersion,
      ...(link === null ? {} : { customerId: link.customerId }),
      ...(lifetimeSeconds === undefined ? {} : { lifetimeSeconds }),
    });
    return context.json(
      {
        session: {
          id: session.claims.sessionId,
          token: session.token,
          visitorId: session.claims.visitorId,
          expiresAt: new Date(session.claims.expiresAt * 1_000).toISOString(),
        },
      },
      201,
    );
  });

  app.get("/v1/client/contact", async (context) => {
    context.header("Cache-Control", "private, no-store");
    const auth = await authenticateCustomer(context);
    return context.json(auth.visitor.email ? { email: auth.visitor.email } : {});
  });

  app.post("/v1/client/contact", async (context) => {
    const auth = await authenticateCustomer(context);
    const request = SaveContactRequestV1Schema.parse(await parseRequestJson(context));
    const thread = request.threadId
      ? await requireOwnedThread(context, auth, request.threadId)
      : null;
    const visitorIds = [...new Set([auth.visitor.id, ...(thread ? [thread.visitorId] : [])])];
    await context.env.DB.batch(
      visitorIds.map((id) =>
        context.env.DB.prepare(
          "UPDATE visitor SET email = ?, updated_at = ? WHERE id = ? AND workspace_id = ? AND inbox_id = ?",
        ).bind(request.email, Date.now(), id, auth.inbox.workspaceId, auth.inbox.inboxId),
      ),
    );
    return context.json({ email: request.email });
  });

  app.post("/v1/client/logout", async (context) => {
    const auth = await authenticateCustomer(context);
    await revokeVisitorSessions(
      createDatabase(context.env.DB),
      auth.visitor.id,
      auth.visitor.sessionVersion,
    );
    return context.json({ ok: true as const });
  });

  app.get("/v1/threads", async (context) => {
    const auth = await authenticateCustomer(context);
    const after = context.req.query("after");
    if (after !== undefined && after.length > 256) {
      throw new ApiHttpError(400, "invalid_request", "Invalid history cursor");
    }
    return context.json(
      await listCustomerThreads(createDatabase(context.env.DB), {
        workspaceId: auth.claims.workspaceId,
        inboxId: auth.claims.inboxId,
        visitorId: auth.visitor.id,
        ...(auth.claims.customerId === undefined ? {} : { customerId: auth.claims.customerId }),
        ...(after === undefined ? {} : { after }),
      }),
    );
  });

  app.get("/v1/thread-statuses", async (context) => {
    context.header("Cache-Control", "private, no-store");
    const auth = await authenticateCustomer(context);
    const after = context.req.query("after");
    if (after !== undefined && after.length > 256) {
      throw new ApiHttpError(400, "invalid_request", "Invalid history cursor");
    }
    return context.json(
      await listCustomerThreadStatuses(createDatabase(context.env.DB), {
        workspaceId: auth.claims.workspaceId,
        inboxId: auth.claims.inboxId,
        visitorId: auth.visitor.id,
        ...(auth.claims.customerId === undefined ? {} : { customerId: auth.claims.customerId }),
        ...(after === undefined ? {} : { after }),
      }),
    );
  });

  app.post("/v1/threads", async (context) => {
    const auth = await authenticateCustomer(context);
    const request = CreateThreadRequestV1Schema.parse(await parseRequestJson(context));
    const createdAt = new Date();
    const id = await deriveThreadId({
      workspaceId: auth.claims.workspaceId,
      inboxId: auth.claims.inboxId,
      visitorId: auth.claims.visitorId,
      clientThreadId: request.clientThreadId,
    });
    const thread = await createThread(createDatabase(context.env.DB), {
      id,
      workspaceId: auth.claims.workspaceId,
      inboxId: auth.claims.inboxId,
      visitorId: auth.claims.visitorId,
      clientThreadId: request.clientThreadId,
      createdAt,
      customerLanguage: null,
    });
    return context.json(
      {
        thread: {
          id: thread.id,
          clientThreadId: thread.clientThreadId,
          state: thread.status,
          createdAt: thread.createdAt.toISOString(),
          updatedAt: thread.updatedAt.toISOString(),
        },
      },
      201,
    );
  });

  app.get("/v1/threads/:threadId", async (context) => {
    const auth = await authenticateCustomer(context);
    return context.json({
      thread: toCustomerThreadV1(
        await requireOwnedThread(context, auth, context.req.param("threadId")),
      ),
    });
  });

  app.post("/v1/threads/:threadId/read", async (context) => {
    const auth = await authenticateCustomer(context);
    const thread = await requireOwnedThread(context, auth, context.req.param("threadId"));
    const { cursor } = MarkThreadReadRequestV1Schema.parse(await parseRequestJson(context));
    const accepted = await acknowledgeCustomerRead(createDatabase(context.env.DB), {
      workspaceId: auth.claims.workspaceId,
      inboxId: auth.claims.inboxId,
      threadId: thread.id,
      cursor,
    });
    if (!accepted) {
      throw new ApiHttpError(
        400,
        "invalid_request",
        "Read cursor does not belong to this conversation",
      );
    }
    return context.json({ ok: true });
  });

  app.get("/v1/threads/:threadId/messages", async (context) => {
    const auth = await authenticateCustomer(context);
    const thread = await requireOwnedThread(context, auth, context.req.param("threadId"));
    const query = parseListQuery(context);
    return context.json(
      await listCustomerMessages(createDatabase(context.env.DB), {
        workspaceId: auth.claims.workspaceId,
        inboxId: auth.claims.inboxId,
        threadId: thread.id,
        ...(query.after === undefined ? {} : { after: query.after }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
      }),
    );
  });

  app.post("/v1/threads/:threadId/messages", async (context) => {
    const auth = await authenticateCustomer(context);
    const thread = await requireOwnedThread(context, auth, context.req.param("threadId"));
    if (thread.status !== "open") {
      throw new ApiHttpError(409, "conflict", "The support thread is closed");
    }
    const request = SendMessageRequestV1Schema.parse(await parseRequestJson(context));
    const db = createDatabase(context.env.DB);
    const attachmentIds = request.attachmentIds ?? [];
    const identity = await deriveCustomerMessageIdentity({
      workspaceId: auth.claims.workspaceId,
      threadId: thread.id,
      clientMessageId: request.clientMessageId,
    });

    let attachments: AttachmentV1[] = [];
    if (attachmentIds.length > 0) {
      const existing = await findCustomerMessageByClientId(db, {
        workspaceId: auth.claims.workspaceId,
        inboxId: auth.claims.inboxId,
        threadId: thread.id,
        clientMessageId: request.clientMessageId,
      });
      if (existing !== null) {
        if (
          existing.originalText !== request.text ||
          JSON.stringify(existing.attachments.map((a) => a.id)) !== JSON.stringify(attachmentIds)
        ) {
          throw new ApiHttpError(
            409,
            "conflict",
            "The client message ID already belongs to another immutable payload",
          );
        }
        const recovered = await recoverCustomerMessage(db, existing, new Date());
        return context.json({ acceptance: messageAcceptance(recovered) }, 200);
      }
      attachments = await claimAttachments(
        context.env,
        auth.claims,
        attachmentIds,
        identity.messageId,
      );
    }

    const created = await createCustomerMessage(db, {
      id: identity.messageId,
      workspaceId: auth.claims.workspaceId,
      inboxId: auth.claims.inboxId,
      threadId: thread.id,
      clientMessageId: request.clientMessageId,
      acceptedAt: new Date(),
      originalText: request.text,
      attachments,
      localeHint: auth.visitor.locale,
    });
    if (!created.immutablePayloadMatches) {
      throw new ApiHttpError(
        409,
        "conflict",
        "The client message ID already belongs to another immutable payload",
      );
    }
    return context.json(
      { acceptance: messageAcceptance(created.message) },
      created.inserted ? 201 : 200,
    );
  });

  return app;
}
