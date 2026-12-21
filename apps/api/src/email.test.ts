import { env } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
  createCustomerFixture,
  createTestEnv,
  seedTopology,
  TEST_ORIGIN,
  TEST_TOPOLOGY,
} from "../test/fixtures";
import { runInboundThreadEmail, runScheduledEmailDelivery } from "./backend/boundary";
import { sha256Hex } from "./domain/crypto";
import { customerEmailPreview, emailPreview } from "./domain/email";
import type { IncomingEmail } from "./env";
import { createHttpApp } from "./http";

beforeEach(() => seedTopology());

const agentToken = "test-only-email-agent-token";
const config = JSON.stringify({
  from: "support@example.com",
  replyDomain: "reply.example.com",
  name: "Example",
});

async function queued(emailConfig = config) {
  await env.DB.prepare("UPDATE inbox SET email_config=? WHERE id=?")
    .bind(emailConfig, TEST_TOPOLOGY.inboxId)
    .run();
  const customer = await createCustomerFixture();
  const send = vi.fn().mockResolvedValue({ messageId: "provider-123" });
  const apiEnv = {
    ...createTestEnv({
      EMAIL: { send },
      ATTACHMENTS: (env as unknown as { ATTACHMENTS: R2Bucket }).ATTACHMENTS,
      PUBLIC_API_URL: "https://api.example.test",
    }),
    [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: await sha256Hex(agentToken),
    [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
  };
  const sendReply = async () => {
    const response = await createHttpApp().request(
      `/v1/agent/threads/${customer.threadId}/replies`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${agentToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          text: "Your export is ready.",
          idempotencyKey: "email-reply-1",
        }),
      },
      apiEnv,
    );
    expect(response.status).toBe(202);
    return response.json<{ messageId: string }>();
  };
  const { messageId } = await sendReply();
  const route = await env.DB.prepare("SELECT * FROM thread_email_route").first<{
    token: string;
    recipient: string;
  }>();
  return {
    apiEnv,
    send,
    route: route!,
    threadId: customer.threadId,
    sessionToken: customer.sessionToken,
    messageId,
    replayReply: sendReply,
  };
}

async function makeDue() {
  await env.DB.prepare("UPDATE email_delivery SET due_at=?")
    .bind(Date.now() - 1)
    .run();
}

const htmlBody =
  '<html><body><p>Here is the <a href="https://drive.google.com/example?a=1&amp;b=2">document</a>.</p><script>alert(1)</script></body></html>';
const multipart = `Content-Type: multipart/mixed; boundary="parts"\r\n\r\n--parts\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${htmlBody}\r\n--parts\r\nContent-Type: application/octet-stream\r\nContent-Disposition: attachment; filename="report.bin"\r\nContent-Transfer-Encoding: base64\r\n\r\nAAECAwQ=\r\n--parts--`;

it("queues once, sends customer-visible text once, and tolerates legacy operator email_config", async () => {
  const legacyConfig = JSON.stringify({
    from: "support@example.com",
    replyDomain: "reply.example.com",
    name: "Example",
    unreadDelaySeconds: 600,
    operator: {
      forwardTo: "owner@example.net",
      allowedReplyFrom: ["owner@example.net"],
    },
  });
  const { apiEnv, send } = await queued(legacyConfig);
  await makeDue();
  await runScheduledEmailDelivery(apiEnv);
  await runScheduledEmailDelivery(apiEnv);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ text: "Your export is ready.", from: "support@example.com" }),
  );
  expect(await env.DB.prepare("SELECT status, provider_id FROM email_delivery").first()).toEqual({
    status: "sent",
    provider_id: "provider-123",
  });
});

it("holds ambiguous delivery instead of sending duplicates", async () => {
  const { apiEnv, send } = await queued();
  vi.mocked(send).mockRejectedValue(new Error("connection lost"));
  await makeDue();
  await runScheduledEmailDelivery(apiEnv);
  await runScheduledEmailDelivery(apiEnv);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await env.DB.prepare("SELECT status FROM email_delivery").first()).toEqual({
    status: "unknown",
  });
});

it("routes customer reply emails directly into D1 once, preserves HTML/files, and rejects operator+ and invalid senders", async () => {
  const { apiEnv, route, threadId, sessionToken } = await queued();
  function incoming(
    options: {
      from?: string;
      headerFrom?: string;
      to?: string;
      sourceId?: string;
      content?: string;
    } = {},
  ): IncomingEmail {
    const from = options.from ?? route.recipient;
    const to = options.to ?? `reply+${route.token}@reply.example.com`;
    const sourceId = options.sourceId ?? "<one@example.test>";
    const content = options.content ?? "Content-Type: text/plain; charset=utf-8\r\n\r\nThank you!";
    const raw = `From: ${options.headerFrom ?? from}\r\nTo: ${to}\r\nMessage-ID: ${sourceId}\r\nMIME-Version: 1.0\r\n${content}`;
    return {
      from,
      to,
      rawSize: new TextEncoder().encode(raw).byteLength,
      raw: new Response(raw).body!,
      headers: new Headers({ "message-id": sourceId }),
      setReject: vi.fn(),
    };
  }

  const firstMail = incoming({ content: multipart });
  await Promise.all([
    runInboundThreadEmail(firstMail, apiEnv),
    runInboundThreadEmail(incoming({ content: multipart }), apiEnv),
  ]);
  expect(firstMail.setReject).not.toHaveBeenCalled();

  await runInboundThreadEmail(
    incoming({ content: "Content-Type: text/plain\r\n\r\nMutated" }),
    apiEnv,
  );

  const messages = await env.DB.prepare(
    "SELECT id, original_text, customer_visible_text, processing_status, customer_availability, attachments FROM message WHERE thread_id=? AND direction='customer_to_operator'",
  )
    .bind(threadId)
    .all<{
      id: string;
      original_text: string;
      customer_visible_text: string;
      processing_status: string;
      customer_availability: string;
      attachments: string;
    }>();
  expect(messages.results).toHaveLength(1);
  const storedMessage = messages.results[0]!;
  expect(storedMessage.original_text).toContain("Here is the document.");
  expect(storedMessage.original_text).not.toContain("alert");
  expect(storedMessage.processing_status).toBe("succeeded");
  expect(storedMessage.customer_availability).toBe("available");
  expect(JSON.parse(storedMessage.attachments)).toHaveLength(1);

  expect(await env.DB.prepare("SELECT count(*) AS n FROM email_ingress").first("n")).toBe(0);
  expect(
    await env.DB.prepare("SELECT last_customer_at FROM thread WHERE id=?")
      .bind(threadId)
      .first("last_customer_at"),
  ).not.toBeNull();

  const source = (await env.DB.prepare("SELECT * FROM email_source WHERE message_id=?")
    .bind(storedMessage.id)
    .first<{ download_token: string }>())!;
  const app = createHttpApp();
  const htmlDownload = await app.request(
    `/v1/email-files/${source.download_token}/original.html`,
    {},
    apiEnv,
  );
  expect(htmlDownload.status).toBe(200);
  expect(htmlDownload.headers.get("content-disposition")).toContain("attachment");
  expect(htmlDownload.headers.get("content-security-policy")).toContain("sandbox");
  expect(await htmlDownload.text()).toBe(`${htmlBody}\n`);

  const transcript = await app.request(
    `/v1/threads/${threadId}/messages`,
    { headers: { origin: TEST_ORIGIN, authorization: `Bearer ${sessionToken}` } },
    apiEnv,
  );
  expect(await transcript.text()).toContain("Here is the document.");

  const operatorAddress = incoming({ to: `operator+${route.token}@reply.example.com` });
  await runInboundThreadEmail(operatorAddress, apiEnv);
  expect(operatorAddress.setReject).toHaveBeenCalledWith("Unknown support reply address");

  const attacker = incoming({ from: "other@example.test", sourceId: "<two@example.test>" });
  await runInboundThreadEmail(attacker, apiEnv);
  expect(attacker.setReject).toHaveBeenCalled();

  const headerMismatch = incoming({
    headerFrom: "spoofed@example.test",
    sourceId: "<three@example.test>",
  });
  await runInboundThreadEmail(headerMismatch, apiEnv);
  expect(headerMismatch.setReject).toHaveBeenCalled();

  const robot = incoming({ sourceId: "<four@example.test>" });
  robot.headers.set("auto-submitted", "auto-replied");
  await runInboundThreadEmail(robot, apiEnv);
  expect(robot.setReject).toHaveBeenCalled();

  await env.DB.prepare("UPDATE thread SET status='closed' WHERE id=?").bind(threadId).run();
  const closed = incoming({ sourceId: "<five@example.test>" });
  await runInboundThreadEmail(closed, apiEnv);
  expect(closed.setReject).toHaveBeenCalled();
});

it("rejects inbound reply emails from a visitor's old address after visitor email changes", async () => {
  const { apiEnv, route, threadId } = await queued();
  await env.DB.prepare("UPDATE visitor SET email = 'moved@example.test'").run();

  const to = `reply+${route.token}@reply.example.com`;
  const sourceId = "<old-sender@example.test>";
  const raw = `From: ${route.recipient}\r\nTo: ${to}\r\nMessage-ID: ${sourceId}\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nReply from stale address`;
  const staleSenderMail: IncomingEmail = {
    from: route.recipient,
    to,
    rawSize: new TextEncoder().encode(raw).byteLength,
    raw: new Response(raw).body!,
    headers: new Headers({ "message-id": sourceId }),
    setReject: vi.fn(),
  };

  await runInboundThreadEmail(staleSenderMail, apiEnv);

  expect(staleSenderMail.setReject).toHaveBeenCalledWith("Unknown support reply address or sender");
  expect(
    await env.DB.prepare(
      "SELECT count(*) AS n FROM message WHERE thread_id=? AND direction='customer_to_operator'",
    )
      .bind(threadId)
      .first("n"),
  ).toBe(0);
});

it("does nothing when email is disabled or the customer has no address", async () => {
  const { apiEnv, send, replayReply } = await queued();
  await env.DB.prepare("DELETE FROM email_delivery").run();
  await env.DB.prepare("UPDATE visitor SET email = NULL").run();
  await replayReply();
  await runScheduledEmailDelivery(apiEnv);
  expect(send).not.toHaveBeenCalled();
});

it("waits ten minutes from publication and does not reset the deadline on retry", async () => {
  const { apiEnv, send, replayReply } = await queued();
  const row = await env.DB.prepare(
    "SELECT d.due_at,e.event_at FROM email_delivery d JOIN customer_transcript_entry e ON e.row_id=d.transcript_cursor",
  ).first<{ due_at: number; event_at: number }>();
  expect(row!.due_at - row!.event_at).toBe(600000);
  await replayReply();
  expect(await env.DB.prepare("SELECT due_at FROM email_delivery").first("due_at")).toBe(
    row!.due_at,
  );
  await runScheduledEmailDelivery(apiEnv);
  expect(send).not.toHaveBeenCalled();
});

it("cancels durably when a client reads, including reads before enqueue", async () => {
  const { apiEnv, send, threadId, sessionToken, replayReply } = await queued();
  const cursor = String(
    await env.DB.prepare("SELECT transcript_cursor FROM email_delivery").first("transcript_cursor"),
  );
  const ack = await createHttpApp().request(
    `/v1/threads/${threadId}/read`,
    {
      method: "POST",
      headers: {
        origin: TEST_ORIGIN,
        authorization: `Bearer ${sessionToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ cursor }),
    },
    apiEnv,
  );
  expect(ack.status).toBe(200);
  expect(await env.DB.prepare("SELECT status FROM email_delivery").first("status")).toBe(
    "cancelled",
  );
  await env.DB.prepare("DELETE FROM email_delivery").run();
  await replayReply();
  expect(await env.DB.prepare("SELECT status FROM email_delivery").first("status")).toBe(
    "cancelled",
  );
  await makeDue();
  await runScheduledEmailDelivery(apiEnv);
  expect(send).not.toHaveBeenCalled();
});

it("does not send a reply the customer read after it was claimed for sending", async () => {
  const { apiEnv, send, threadId } = await queued();
  await makeDue();
  await env.DB.prepare(
    `CREATE TRIGGER read_during_send AFTER UPDATE OF status ON email_delivery WHEN NEW.status='sending'
     BEGIN UPDATE thread SET customer_read_cursor=NEW.transcript_cursor; END`,
  ).run();
  await runScheduledEmailDelivery(apiEnv);
  expect(send).not.toHaveBeenCalled();
  expect(
    await env.DB.prepare(
      "SELECT d.status,t.customer_read_cursor>0 AS was_read FROM email_delivery d JOIN thread t ON t.id=?",
    )
      .bind(threadId)
      .first(),
  ).toEqual({ status: "cancelled", was_read: 1 });
});

it("batches overdue replies, leaves newer replies pending, and avoids concurrent duplicates", async () => {
  const { apiEnv, send } = await queued();
  await makeDue();
  await env.DB.prepare(`INSERT INTO email_delivery (message_id,route_token,sender,reply_to,subject,body,updated_at,due_at,transcript_cursor)
    SELECT 'second',route_token,sender,reply_to,subject,'Second reply',updated_at,due_at,transcript_cursor FROM email_delivery`).run();
  await env.DB.prepare(`INSERT INTO email_delivery (message_id,route_token,sender,reply_to,subject,body,updated_at,due_at,transcript_cursor)
    SELECT 'newer',route_token,sender,reply_to,subject,'New reply',updated_at,?,transcript_cursor FROM email_delivery LIMIT 1`)
    .bind(Date.now() + 600000)
    .run();
  await Promise.all([runScheduledEmailDelivery(apiEnv), runScheduledEmailDelivery(apiEnv)]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[0].text).toContain("Second reply");
  expect(send.mock.calls[0]?.[0].text).not.toContain("New reply");
  expect(
    await env.DB.prepare("SELECT status FROM email_delivery WHERE message_id='newer'").first(
      "status",
    ),
  ).toBe("pending");
});

it("suppresses a queued delivery to an address the customer has replaced", async () => {
  const { apiEnv, send } = await queued();
  await makeDue();
  await env.DB.prepare("UPDATE visitor SET email='new@example.com'").run();
  await runScheduledEmailDelivery(apiEnv);
  expect(send).not.toHaveBeenCalled();
  expect(await env.DB.prepare("SELECT status FROM email_delivery").first("status")).toBe(
    "cancelled",
  );
});

it("includes file links in customer follow-ups and bounds previews safely", async () => {
  const { apiEnv, send, messageId } = await queued();
  await env.DB.prepare("UPDATE message SET attachments=? WHERE id=?")
    .bind(
      JSON.stringify([
        {
          id: `att_${"a".repeat(64)}`,
          name: "invoice.pdf",
          contentType: "application/pdf",
          size: 42,
          downloadUrl: "https://api.example.test/v1/files/download-token",
        },
      ]),
      messageId,
    )
    .run();
  await makeDue();
  await runScheduledEmailDelivery(apiEnv);
  expect(send.mock.calls[0]?.[0].text).toBe(
    "Your export is ready.\ninvoice.pdf: https://api.example.test/v1/files/download-token",
  );
  expect(send.mock.calls[0]?.[0].html).toBeUndefined();

  expect(await emailPreview({ html: "<p>A &amp; B &#x1F600;</p>" })).toBe("A & B 😀");
  const truncated = await emailPreview({ text: "x".repeat(9000) });
  expect(truncated.length).toBeLessThanOrEqual(6000);
  expect(truncated).toContain("[Email preview truncated.]");
  expect(truncated).not.toContain("preserved");
  expect(customerEmailPreview(`reply to operator+${"a".repeat(32)}@example.com`)).toBe(
    "reply to [private operator reply address]",
  );
});
