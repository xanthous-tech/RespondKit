import {
  InboxIdSchema,
  ThreadIdSchema,
  WorkspaceIdSchema,
  deriveCustomerMessageIdentity,
  type AttachmentV1,
  type InboxId,
} from "@respondkit/protocol";
import { Clock, DateTime, Effect } from "effect";
import PostalMime from "postal-mime";
import { z } from "zod";

import { buildEmailFileHeaders, sanitizeAttachmentFilename } from "../../domain/attachments";
import { randomHexToken } from "../../domain/crypto";
import {
  customerEmailPreview,
  emailPreview,
  formatBatchedEmailText,
  formatReplyEmailSubject,
  formatReplyToAddress,
  isAutomatedEmail,
  isValidMessageId,
  parseReplyAddress,
  resolvePublicEmailUrl,
} from "../../domain/email";
import { deriveEmailAttachmentId, deriveEmailClientMessageId } from "../../domain/identity";
import type { IncomingEmail } from "../../env";
import { EmailError, NotFound } from "../errors";
import { AttachmentsRepo } from "../repositories/attachments";
import { ConversationsRepo } from "../repositories/conversations";
import { EmailRepo } from "../repositories/email";
import { WorkspacesRepo } from "../repositories/workspaces";
import { AttachmentsStore } from "../services/attachments-store";
import { EmailSender } from "../services/email-sender";
import { RuntimeConfig } from "../services/runtime-config";

export const enqueueReplyEmail = Effect.fn("enqueueReplyEmail")(function* (messageId: string) {
  const emailRepo = yield* EmailRepo;
  const row = yield* emailRepo.findPublishedReplyForEmail(messageId);
  if (!row?.email) {
    return;
  }
  const workspaces = yield* WorkspacesRepo;
  const emailConfig = yield* workspaces.findInboxEmailConfig(row.inbox_id as InboxId);
  if (emailConfig === null) {
    return;
  }
  const parsedRecipient = z.email().safeParse(row.email);
  if (!parsedRecipient.success) {
    return yield* new EmailError({
      operation: "email.parseRecipient",
      cause: parsedRecipient.error,
    });
  }
  const recipient = parsedRecipient.data.toLowerCase();
  const routeToken = yield* emailRepo.ensureThreadEmailRoute(
    row.thread_id,
    recipient,
    randomHexToken(1),
  );
  if (routeToken === null) {
    return yield* new EmailError({
      operation: "email.ensureRoute",
      cause: "Email route missing",
    });
  }
  const nowMs = yield* Clock.currentTimeMillis;
  yield* emailRepo.insertEmailDelivery({
    messageId,
    routeToken,
    sender: emailConfig.from,
    replyTo: formatReplyToAddress(routeToken, emailConfig.replyDomain),
    subject: formatReplyEmailSubject(emailConfig.name, row.thread_id),
    body: row.body,
    updatedAtMs: nowMs,
    dueAtMs: row.event_at + emailConfig.unreadDelaySeconds * 1_000,
    transcriptCursor: row.cursor,
    threadId: row.thread_id,
  });
});

export const deliverPendingEmails = Effect.fn("deliverPendingEmails")(function* () {
  const sender = yield* EmailSender;
  if (!sender.isConfigured) {
    return;
  }
  const emailRepo = yield* EmailRepo;
  const workspaces = yield* WorkspacesRepo;
  const startNowMs = yield* Clock.currentTimeMillis;
  yield* emailRepo.markStaleSendingUnknown(startNowMs - 600_000);
  const groups = yield* emailRepo.listDueEmailGroups(startNowMs);

  for (const mail of groups) {
    const emailConfig = yield* workspaces.findInboxEmailConfig(mail.inbox_id as InboxId);
    if (emailConfig === null) {
      continue;
    }
    const batchId = crypto.randomUUID();
    const claimNowMs = yield* Clock.currentTimeMillis;
    yield* emailRepo.claimDueGroupForSending({
      batchId,
      nowMs: claimNowMs,
      routeToken: mail.route_token,
      sender: mail.sender,
      replyTo: mail.reply_to,
      subject: mail.subject,
    });
    const cancelNowMs = yield* Clock.currentTimeMillis;
    yield* emailRepo.cancelStaleBatchItems(batchId, cancelNowMs);
    const remaining = yield* emailRepo.listRemainingSendingItems(batchId);
    if (remaining.length === 0) {
      continue;
    }
    const sent = yield* sender
      .send({
        from: mail.sender,
        to: mail.recipient,
        replyTo: mail.reply_to,
        subject: mail.subject,
        text: formatBatchedEmailText(remaining),
        headers: { "Auto-Submitted": "auto-generated" },
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, messageId: result.messageId })),
        Effect.catchTag("EmailError", () => Effect.succeed({ ok: false as const })),
      );
    const finishNowMs = yield* Clock.currentTimeMillis;
    if (sent.ok) {
      yield* emailRepo.markBatchSent(batchId, sent.messageId, finishNowMs);
    } else {
      yield* emailRepo.markBatchUnknown(batchId, finishNowMs);
    }
  }
});

const captureEmail = Effect.fn("captureEmail")(function* (messageId: string, raw: ReadableStream) {
  const store = yield* AttachmentsStore;
  if (!store.isConfigured) {
    return yield* new EmailError({
      operation: "email.capture",
      cause: "ATTACHMENTS is required for email ingress",
    });
  }
  const emailRepo = yield* EmailRepo;
  let source = yield* emailRepo.findEmailSourceByMessageId(messageId);
  if (source === null) {
    const key = `email/${messageId}/${randomHexToken(1)}.eml`;
    yield* store.put(key, raw);
    const createdAtMs = yield* Clock.currentTimeMillis;
    yield* emailRepo.insertEmailSource({
      messageId,
      rawKey: key,
      downloadToken: randomHexToken(2),
      createdAtMs,
    });
    source = yield* emailRepo.findEmailSourceByMessageId(messageId);
    if (source === null) {
      return yield* new EmailError({
        operation: "email.capture",
        cause: "Email archive missing",
      });
    }
    if (source.raw_key !== key) {
      yield* store.delete(key);
    }
  }

  const buffer = yield* store.getArrayBuffer(source.raw_key);
  if (buffer === null) {
    return yield* new EmailError({
      operation: "email.capture",
      cause: "Email MIME missing from storage",
    });
  }
  const parsed = yield* Effect.promise(() => PostalMime.parse(buffer));
  if (parsed.html !== undefined) {
    const htmlKey = `${source.raw_key}.html`;
    yield* store.put(htmlKey, parsed.html);
    yield* emailRepo.updateEmailSourceHtmlKey(messageId, htmlKey);
  }
  return parsed;
});

const storeEmailAttachments = Effect.fn("storeEmailAttachments")(function* (input: {
  readonly messageId: string;
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly visitorId: string;
  readonly files: Awaited<ReturnType<typeof PostalMime.parse>>["attachments"];
}) {
  const store = yield* AttachmentsStore;
  if (!store.isConfigured) {
    return yield* new EmailError({
      operation: "email.storeAttachments",
      cause: "ATTACHMENTS is required for email files",
    });
  }
  const config = yield* RuntimeConfig;
  const repo = yield* AttachmentsRepo;
  const result: AttachmentV1[] = [];

  for (const [index, file] of input.files.entries()) {
    const id = yield* Effect.promise(() => deriveEmailAttachmentId(input.messageId, index));
    const key = `email/${input.messageId}/attachments/${index}`;
    const token = randomHexToken(2);
    const content =
      typeof file.content === "string" ? new TextEncoder().encode(file.content) : file.content;
    const name = sanitizeAttachmentFilename(file.filename ?? undefined, index);
    const downloadUrl = resolvePublicEmailUrl(config.publicApiUrl, `/v1/files/${token}`);
    if (downloadUrl === null) {
      return yield* new EmailError({
        operation: "email.publicUrl",
        cause: "PUBLIC_API_URL is invalid or missing",
      });
    }
    const row = yield* repo.insertEmailAttachment({
      id,
      scope: {
        workspaceId: input.workspaceId,
        inboxId: input.inboxId,
        visitorId: input.visitorId,
      },
      objectKey: key,
      downloadToken: token,
      downloadUrl,
      name,
      contentType: file.mimeType || "application/octet-stream",
      size: content.byteLength,
      messageId: input.messageId,
    });
    if (row === null) {
      return yield* new EmailError({
        operation: "email.insertAttachment",
        cause: "Email attachment identity conflict",
      });
    }
    if (row.status !== "ready") {
      yield* store.put(key, content);
      yield* repo.markEmailAttachmentReady(id);
    }
    result.push({
      id,
      name,
      contentType: file.mimeType || "application/octet-stream",
      size: content.byteLength,
      downloadUrl: row.download_url,
    });
  }
  return result;
});

const rejectIncomingEmail = (message: IncomingEmail, reason: string) =>
  Effect.sync(() => {
    message.setReject(reason);
  });

const resolveAuthorizedEmailRoute = Effect.fn("resolveAuthorizedEmailRoute")(function* (
  message: IncomingEmail,
) {
  const address = parseReplyAddress(message.to);
  if (address === null) {
    yield* rejectIncomingEmail(message, "Unknown support reply address");
    return null;
  }
  const sender = message.from.toLowerCase();
  const emailRepo = yield* EmailRepo;
  const workspaces = yield* WorkspacesRepo;
  const route = yield* emailRepo.findCustomerEmailRoute(address.token);
  const inboxEmailConfig = route
    ? yield* workspaces.findInboxEmailConfig(route.inbox_id as InboxId)
    : null;
  if (
    !route ||
    !inboxEmailConfig ||
    inboxEmailConfig.replyDomain !== address.domain ||
    route.recipient !== sender ||
    route.current_email?.toLowerCase() !== sender
  ) {
    yield* rejectIncomingEmail(message, "Unknown support reply address or sender");
    return null;
  }
  if (route.status !== "open") {
    yield* rejectIncomingEmail(
      message,
      "This conversation is closed. Start a new conversation in the app.",
    );
    return null;
  }
  if (isAutomatedEmail(message.headers)) {
    yield* rejectIncomingEmail(message, "Automated replies are not accepted");
    return null;
  }
  const sourceId = message.headers.get("message-id");
  if (!isValidMessageId(sourceId)) {
    yield* rejectIncomingEmail(message, "A valid Message-ID is required");
    return null;
  }
  return { address, sender, route, sourceId };
});

export const receiveThreadEmail = Effect.fn("receiveThreadEmail")(function* (
  message: IncomingEmail,
) {
  const authorized = yield* resolveAuthorizedEmailRoute(message);
  if (authorized === null) {
    return;
  }
  const { address, sender, route, sourceId } = authorized;

  const workspaceId = WorkspaceIdSchema.safeParse(route.workspace_id);
  const inboxId = InboxIdSchema.safeParse(route.inbox_id);
  const threadId = ThreadIdSchema.safeParse(route.thread_id);
  if (!workspaceId.success || !inboxId.success || !threadId.success) {
    return yield* new EmailError({
      operation: "email.parseScope",
      cause: "Invalid email route scope",
    });
  }
  const clientMessageId = yield* Effect.promise(() =>
    deriveEmailClientMessageId(address.token, sourceId),
  );
  const identity = yield* Effect.promise(() =>
    deriveCustomerMessageIdentity({
      workspaceId: workspaceId.data,
      threadId: threadId.data,
      clientMessageId,
    }),
  );

  const conversations = yield* ConversationsRepo;
  const existing = yield* conversations.findCustomerMessageByClientId({
    workspaceId: workspaceId.data,
    inboxId: inboxId.data,
    threadId: threadId.data,
    clientMessageId,
  });
  if (existing !== null) {
    return;
  }

  const config = yield* RuntimeConfig;
  if (resolvePublicEmailUrl(config.publicApiUrl, "/") === null) {
    return yield* new EmailError({
      operation: "email.publicUrl",
      cause: "PUBLIC_API_URL is invalid or missing",
    });
  }
  const parsed = yield* captureEmail(identity.messageId, message.raw);
  if (parsed.messageId !== sourceId || parsed.from?.address?.toLowerCase() !== sender) {
    yield* rejectIncomingEmail(
      message,
      "Email headers do not match the authorized sender and Message-ID",
    );
    return;
  }
  const parsedHeaders = new Headers(parsed.headers.map((header) => [header.key, header.value]));
  if (isAutomatedEmail(parsedHeaders)) {
    yield* rejectIncomingEmail(message, "Automated replies are not accepted");
    return;
  }

  const attachments = yield* storeEmailAttachments({
    messageId: identity.messageId,
    workspaceId: workspaceId.data,
    inboxId: inboxId.data,
    visitorId: route.visitor_id,
    files: parsed.attachments,
  });
  const preview = yield* Effect.promise(() => emailPreview(parsed));
  const acceptedAt = yield* DateTime.nowAsDate;
  yield* conversations.createCustomerMessage({
    id: identity.messageId,
    workspaceId: workspaceId.data,
    inboxId: inboxId.data,
    threadId: threadId.data,
    clientMessageId,
    acceptedAt,
    originalText: customerEmailPreview(preview),
    attachments,
  });
});

export const downloadEmailFile = Effect.fn("downloadEmailFile")(function* (
  token: string,
  filename: string,
) {
  if (!/^[a-f0-9]{64}$/.test(token) || !["original.eml", "original.html"].includes(filename)) {
    return yield* new NotFound({ message: "Email file not found." });
  }
  const emailRepo = yield* EmailRepo;
  const source = yield* emailRepo.findEmailSourceByDownloadToken(token);
  const key = filename === "original.eml" ? source?.raw_key : source?.html_key;
  const store = yield* AttachmentsStore;
  if (!key || !store.isConfigured) {
    return yield* new NotFound({ message: "Email file not found." });
  }
  const object = yield* store.getStream(key);
  if (object === null) {
    return yield* new NotFound({ message: "Email file not found." });
  }
  return {
    body: object.body,
    headers: buildEmailFileHeaders(object.size, filename),
  };
});
