import { Hono } from "hono";

import { httpEndpoints } from "./backend/endpoints";
import type { Env } from "./env";

const customerPaths = [
  "/v1/client/*",
  "/v1/threads/*",
  "/v1/thread-statuses",
  "/v1/attachments/*",
] as const;

export function createHttpApp() {
  const app = new Hono<{ Bindings: Env }>();

  app.get("/health", (context) =>
    context.json({
      ok: true,
      service: "respondkit-api",
    }),
  );

  for (const path of customerPaths) {
    app.options(path, (context) => httpEndpoints.corsPreflight(context.req.raw, context.env));
  }

  app.post("/v1/client/sessions", (context) =>
    httpEndpoints.createSession(context.req.raw, context.env),
  );
  app.get("/v1/client/contact", (context) =>
    httpEndpoints.getContact(context.req.raw, context.env),
  );
  app.post("/v1/client/contact", (context) =>
    httpEndpoints.saveContact(context.req.raw, context.env),
  );
  app.post("/v1/client/logout", (context) => httpEndpoints.logout(context.req.raw, context.env));

  app.get("/v1/threads", (context) => httpEndpoints.listThreads(context.req.raw, context.env));
  app.get("/v1/thread-statuses", (context) =>
    httpEndpoints.listThreadStatuses(context.req.raw, context.env),
  );
  app.post("/v1/threads", (context) => httpEndpoints.createThread(context.req.raw, context.env));
  app.get("/v1/threads/:threadId", (context) =>
    httpEndpoints.getThread(context.req.raw, context.req.param("threadId"), context.env),
  );
  app.post("/v1/threads/:threadId/read", (context) =>
    httpEndpoints.markThreadRead(context.req.raw, context.req.param("threadId"), context.env),
  );
  app.get("/v1/threads/:threadId/messages", (context) =>
    httpEndpoints.listThreadMessages(context.req.raw, context.req.param("threadId"), context.env),
  );
  app.post("/v1/threads/:threadId/messages", (context) =>
    httpEndpoints.sendThreadMessage(context.req.raw, context.req.param("threadId"), context.env),
  );

  app.post("/v1/attachments", (context) =>
    httpEndpoints.createAttachment(context.req.raw, context.env),
  );
  app.put("/v1/attachments/:id/parts/:part", (context) =>
    httpEndpoints.uploadAttachmentPart(
      context.req.raw,
      context.req.param("id"),
      context.req.param("part"),
      context.env,
    ),
  );
  app.post("/v1/attachments/:id/complete", (context) =>
    httpEndpoints.completeAttachment(context.req.raw, context.req.param("id"), context.env),
  );
  app.delete("/v1/attachments/:id", (context) =>
    httpEndpoints.abortAttachment(context.req.raw, context.req.param("id"), context.env),
  );
  app.get("/v1/files/:token", (context) =>
    httpEndpoints.downloadPublicFile(context.req.param("token"), context.env),
  );
  app.get("/v1/email-files/:token/:filename", (context) =>
    httpEndpoints.downloadEmailFile(
      context.req.param("token"),
      context.req.param("filename"),
      context.env,
    ),
  );

  app.get("/v1/agent/threads", (context) =>
    httpEndpoints.listAgentThreads(context.req.raw, context.env),
  );
  app.get("/v1/agent/threads/:id", (context) =>
    httpEndpoints.getAgentThread(context.req.raw, context.req.param("id"), context.env),
  );
  app.post("/v1/agent/threads/:id/replies", (context) =>
    httpEndpoints.postAgentReply(context.req.raw, context.req.param("id"), context.env),
  );
  app.get("/v1/agent/threads/:id/attachments/:attachmentId", (context) =>
    httpEndpoints.downloadAgentAttachment(
      context.req.raw,
      context.req.param("id"),
      context.req.param("attachmentId"),
      context.env,
    ),
  );

  return app;
}
