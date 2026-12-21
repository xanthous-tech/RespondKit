import { createCustomerMessage, findCustomerMessageByClientId } from "@respondkit/conversations";
import {
  ClientMessageIdSchema,
  InboxIdSchema,
  ThreadIdSchema,
  WorkspaceIdSchema,
  deriveCustomerMessageIdentity,
} from "@respondkit/protocol";
import { createDatabase } from "./db";
import { emailSettings } from "./email-config";
import {
  captureEmail,
  customerEmailPreview,
  emailHash,
  emailPreview,
  publicEmailUrl,
  storeEmailAttachments,
} from "./email-content";
import type { Env } from "./env";

export type IncomingEmail = Pick<
  ForwardableEmailMessage,
  "from" | "to" | "headers" | "raw" | "rawSize" | "setReject"
>;

interface CustomerEmailRoute {
  recipient: string;
  thread_id: string;
  workspace_id: string;
  inbox_id: string;
  visitor_id: string;
  status: string;
  current_email: string | null;
}

function automated(headers: Headers): boolean {
  const value = headers.get("auto-submitted");
  return (
    (value !== null && value.toLowerCase() !== "no") ||
    /^(bulk|list|junk)$/i.test(headers.get("precedence") ?? "")
  );
}

async function resolveCustomerEmailRoute(
  env: Env,
  token: string,
  domain: string,
  sender: string,
): Promise<CustomerEmailRoute | null> {
  const route = await env.DB.prepare(
    `SELECT r.recipient, t.id AS thread_id, t.workspace_id, t.inbox_id, t.visitor_id, t.status, v.email AS current_email
     FROM thread_email_route r
     JOIN thread t ON t.id = r.thread_id
     JOIN visitor v ON v.id = t.visitor_id
     WHERE r.token = ?`,
  )
    .bind(token)
    .first<CustomerEmailRoute>();
  if (!route) {
    return null;
  }
  const config = await emailSettings(env, route.inbox_id);
  if (
    !config ||
    config.replyDomain !== domain ||
    route.recipient !== sender ||
    route.current_email?.toLowerCase() !== sender
  ) {
    return null;
  }
  return route;
}

export async function receiveThreadEmail(message: IncomingEmail, env: Env): Promise<void> {
  const reject = (reason: string) => message.setReject(reason);
  const address = /^reply\+([a-f0-9]{32})@(.+)$/i.exec(message.to);
  if (!address) {
    return reject("Unknown support reply address");
  }
  const token = address[1]!.toLowerCase();
  const domain = address[2]!.toLowerCase();
  const sender = message.from.toLowerCase();

  const route = await resolveCustomerEmailRoute(env, token, domain, sender);
  if (!route) {
    return reject("Unknown support reply address or sender");
  }
  if (route.status !== "open") {
    return reject("This conversation is closed. Start a new conversation in the app.");
  }
  if (automated(message.headers)) {
    return reject("Automated replies are not accepted");
  }
  const sourceId = message.headers.get("message-id");
  if (!sourceId || sourceId.length > 998 || /[\r\n]/.test(sourceId)) {
    return reject("A valid Message-ID is required");
  }

  const workspaceId = WorkspaceIdSchema.parse(route.workspace_id);
  const inboxId = InboxIdSchema.parse(route.inbox_id);
  const threadId = ThreadIdSchema.parse(route.thread_id);
  const digest = await emailHash(JSON.stringify([token, sourceId]));
  const clientMessageId = ClientMessageIdSchema.parse(`email_${digest}`);
  const identity = await deriveCustomerMessageIdentity({
    workspaceId,
    threadId,
    clientMessageId,
  });

  const db = createDatabase(env.DB);
  const existing = await findCustomerMessageByClientId(db, {
    workspaceId,
    inboxId,
    threadId,
    clientMessageId,
  });
  if (existing !== null) {
    return;
  }

  publicEmailUrl(env, "/");
  const parsed = await captureEmail(env, identity.messageId, message.raw);
  if (parsed.messageId !== sourceId || parsed.from?.address?.toLowerCase() !== sender) {
    return reject("Email headers do not match the authorized sender and Message-ID");
  }
  const parsedHeaders = new Headers(parsed.headers.map((header) => [header.key, header.value]));
  if (automated(parsedHeaders)) {
    return reject("Automated replies are not accepted");
  }

  const attachments = await storeEmailAttachments(
    env,
    {
      messageId: identity.messageId,
      workspaceId,
      inboxId,
      visitorId: route.visitor_id,
    },
    parsed.attachments,
  );
  const originalText = customerEmailPreview(await emailPreview(parsed));
  await createCustomerMessage(db, {
    id: identity.messageId,
    workspaceId,
    inboxId,
    threadId,
    clientMessageId,
    acceptedAt: new Date(),
    originalText,
    attachments,
  });
}
