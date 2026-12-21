import type { ThreadId } from "@respondkit/protocol";
import { Effect } from "effect";

import type { Env } from "../env";
import { respondHttp } from "./boundary";
import {
  downloadAgentAttachment,
  getAgentThread,
  listAgentThreads,
  postAgentReply,
} from "./operations/agent";
import {
  abortAttachmentUpload,
  completeAttachmentUpload,
  createAttachmentUpload,
  downloadPublicFile,
  uploadAttachmentPart,
} from "./operations/attachments";
import { handleCorsPreflight, type CustomerAuthHeaders } from "./operations/customer-auth";
import { downloadEmailFile } from "./operations/email";
import { parseRequestJson } from "./operations/request-parsing";
import {
  createClientSession,
  getClientContact,
  logoutClient,
  saveClientContact,
} from "./operations/sessions";
import {
  createCustomerThread,
  getCustomerThread,
  listThreadMessages,
  listThreads,
  listThreadStatuses,
  markThreadRead,
  sendThreadMessage,
} from "./operations/threads";

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function customerHeaders(request: Request): CustomerAuthHeaders {
  return {
    authorization: request.headers.get("authorization") ?? undefined,
    origin: request.headers.get("origin") ?? undefined,
  };
}

function authorizationHeader(request: Request): string | undefined {
  return request.headers.get("authorization") ?? undefined;
}

function queryRecord(request: Request): Record<string, string | undefined> {
  const url = new URL(request.url);
  const record: Record<string, string | undefined> = {};
  for (const [key, value] of url.searchParams.entries()) {
    record[key] = value;
  }
  return record;
}

function cfRegion(request: Request): string | undefined {
  const cf = (
    request as Request & {
      readonly cf?: { readonly country?: string; readonly region?: string };
    }
  ).cf;
  return cf?.country ?? cf?.region;
}

export const httpEndpoints = {
  corsPreflight: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/*" }, () =>
      handleCorsPreflight(request.headers.get("origin") ?? undefined).pipe(
        Effect.map(() => new Response(null, { status: 204 })),
      ),
    ),

  createSession: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/client/sessions" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text());
        const result = yield* createClientSession({
          rawBody,
          origin: request.headers.get("origin") ?? undefined,
          userAgent: request.headers.get("user-agent") ?? undefined,
          observedRegion: cfRegion(request),
        });
        return jsonResponse(result, 201);
      }),
    ),

  getContact: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/client/contact", cacheControl: "private, no-store" }, () =>
      getClientContact(customerHeaders(request)).pipe(Effect.map((body) => jsonResponse(body))),
    ),

  saveContact: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/client/contact" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text());
        const result = yield* saveClientContact(customerHeaders(request), rawBody);
        return jsonResponse(result);
      }),
    ),

  logout: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/client/logout" }, () =>
      logoutClient(customerHeaders(request)).pipe(Effect.map((body) => jsonResponse(body))),
    ),

  listThreads: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/threads" }, () =>
      listThreads(customerHeaders(request), queryRecord(request).after).pipe(
        Effect.map((body) => jsonResponse(body)),
      ),
    ),

  listThreadStatuses: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/thread-statuses", cacheControl: "private, no-store" }, () =>
      listThreadStatuses(customerHeaders(request), queryRecord(request).after).pipe(
        Effect.map((body) => jsonResponse(body)),
      ),
    ),

  createThread: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/threads" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text());
        const result = yield* createCustomerThread(customerHeaders(request), rawBody);
        return jsonResponse(result, 201);
      }),
    ),

  getThread: (request: Request, threadId: string, env: Env) =>
    respondHttp(env, { route: "/v1/threads/:threadId" }, () =>
      getCustomerThread(customerHeaders(request), threadId as ThreadId).pipe(
        Effect.map((body) => jsonResponse(body)),
      ),
    ),

  markThreadRead: (request: Request, threadId: string, env: Env) =>
    respondHttp(env, { route: "/v1/threads/:threadId/read" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text());
        const result = yield* markThreadRead({
          headers: customerHeaders(request),
          threadId: threadId as ThreadId,
          rawBody,
        });
        return jsonResponse(result);
      }),
    ),

  listThreadMessages: (request: Request, threadId: string, env: Env) =>
    respondHttp(env, { route: "/v1/threads/:threadId/messages" }, () => {
      const query = queryRecord(request);
      return listThreadMessages({
        headers: customerHeaders(request),
        threadId: threadId as ThreadId,
        after: query.after,
        rawLimit: query.limit,
      }).pipe(Effect.map((body) => jsonResponse(body)));
    }),

  sendThreadMessage: (request: Request, threadId: string, env: Env) =>
    respondHttp(env, { route: "/v1/threads/:threadId/messages" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text());
        const result = yield* sendThreadMessage({
          headers: customerHeaders(request),
          threadId: threadId as ThreadId,
          rawBody,
        });
        return jsonResponse(result.body, result.status);
      }),
    ),

  createAttachment: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/attachments" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text());
        const result = yield* createAttachmentUpload({
          headers: customerHeaders(request),
          rawBody,
          requestUrl: request.url,
        });
        return jsonResponse(result);
      }),
    ),

  uploadAttachmentPart: (request: Request, id: string, part: string, env: Env) =>
    respondHttp(env, { route: "/v1/attachments/:id/parts/:part" }, () =>
      uploadAttachmentPart({
        headers: customerHeaders(request),
        id,
        rawPart: part,
        contentLengthHeader: request.headers.get("content-length") ?? undefined,
        body: request.body,
      }).pipe(Effect.map((body) => jsonResponse(body))),
    ),

  completeAttachment: (request: Request, id: string, env: Env) =>
    respondHttp(env, { route: "/v1/attachments/:id/complete" }, () =>
      completeAttachmentUpload({
        headers: customerHeaders(request),
        id,
      }).pipe(Effect.map((body) => jsonResponse(body))),
    ),

  abortAttachment: (request: Request, id: string, env: Env) =>
    respondHttp(env, { route: "/v1/attachments/:id" }, () =>
      abortAttachmentUpload({
        headers: customerHeaders(request),
        id,
      }).pipe(Effect.map((body) => jsonResponse(body))),
    ),

  downloadPublicFile: (token: string, env: Env) =>
    respondHttp(env, { route: "/v1/files/:token" }, () =>
      downloadPublicFile(token).pipe(
        Effect.map(({ body, headers }) => new Response(body, { headers })),
      ),
    ),

  downloadEmailFile: (token: string, filename: string, env: Env) =>
    respondHttp(env, { route: "/v1/email-files/:token/:filename" }, () =>
      downloadEmailFile(token, filename).pipe(
        Effect.map(({ body, headers }) => new Response(body, { headers })),
      ),
    ),

  listAgentThreads: (request: Request, env: Env) =>
    respondHttp(env, { route: "/v1/agent/threads", cacheControl: "no-store" }, () =>
      listAgentThreads(authorizationHeader(request), queryRecord(request)).pipe(
        Effect.map((body) => jsonResponse(body)),
      ),
    ),

  getAgentThread: (request: Request, threadId: string, env: Env) =>
    respondHttp(env, { route: "/v1/agent/threads/:id", cacheControl: "no-store" }, () =>
      getAgentThread({
        authorization: authorizationHeader(request),
        threadId: threadId as ThreadId,
        rawQuery: queryRecord(request),
      }).pipe(Effect.map((body) => jsonResponse(body))),
    ),

  postAgentReply: (request: Request, threadId: string, env: Env) =>
    respondHttp(env, { route: "/v1/agent/threads/:id/replies", cacheControl: "no-store" }, () =>
      Effect.gen(function* () {
        const rawBody = yield* parseRequestJson(() => request.text(), {
          maxLength: 32_000,
          invalidMessage: "Invalid JSON",
          tooLargeMessage: "Request is too large",
        });
        const result = yield* postAgentReply({
          authorization: authorizationHeader(request),
          threadId: threadId as ThreadId,
          rawBody,
        });
        return jsonResponse(result, 202);
      }),
    ),

  downloadAgentAttachment: (request: Request, threadId: string, attachmentId: string, env: Env) =>
    respondHttp(
      env,
      { route: "/v1/agent/threads/:id/attachments/:attachmentId", cacheControl: "no-store" },
      () =>
        downloadAgentAttachment({
          authorization: authorizationHeader(request),
          threadId: threadId as ThreadId,
          rawAttachmentId: attachmentId,
        }).pipe(Effect.map(({ body, headers }) => new Response(body, { headers }))),
    ),
};
