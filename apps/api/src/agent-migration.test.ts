import { applyD1Migrations, env, reset, type D1Migration } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { createTestEnv, seedTopology, TEST_TOPOLOGY } from "../test/fixtures";
import { agentTokenHash } from "./agent-api";
import { deliverPendingEmails } from "./email";
import { createHttpApp } from "./http";

declare const __D1_MIGRATIONS__: D1Migration[];

it("upgrades existing 0008 data through 0013 preserving transcripts and backfilling thread columns", async () => {
  await reset();
  await applyD1Migrations(
    env.DB,
    __D1_MIGRATIONS__.filter((migration) => migration.name < "0009"),
  );
  await seedTopology();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO visitor(id,workspace_id,inbox_id,installation_id) VALUES ('legacy-visitor',?,?, 'legacy')",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
    env.DB.prepare(
      "INSERT INTO thread(id,workspace_id,inbox_id,visitor_id,client_thread_id) VALUES ('legacy-thread',?,?, 'legacy-visitor','legacy')",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,original_text,customer_visible_text,customer_availability,processing_status,accepted_at) VALUES ('legacy-message',?,?,'legacy-thread','legacy-workflow','operator_to_customer','Existing reply','Existing reply','available','succeeded',1000)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
  ]);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,original_text,customer_visible_text,client_message_id,accepted_at) VALUES ('legacy-customer',?,?,'legacy-thread','legacy-customer-workflow','customer_to_operator','Existing question','Existing question','legacy-client',500)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,original_text,customer_visible_text,customer_availability,processing_status,accepted_at) VALUES ('legacy-email',?,?,'legacy-thread','legacy-email-workflow','operator_to_customer','Email answer','Email answer','available','succeeded',1500)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
    env.DB.prepare("INSERT INTO email_ingress VALUES ('legacy-email',?)").bind(
      JSON.stringify({ source: "email", email: { sender: "operator@example.test" } }),
    ),
    env.DB.prepare(
      "INSERT INTO customer_transcript_entry(workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at) VALUES (?,?,'legacy-thread','legacy-email',1,'available',1500)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
  ]);
  await applyD1Migrations(env.DB, __D1_MIGRATIONS__);
  expect(
    await env.DB.prepare(
      "SELECT original_text,author_kind,author_name FROM message WHERE id='legacy-message'",
    ).first(),
  ).toEqual({ original_text: "Existing reply", author_kind: "operator", author_name: null });
  expect(
    await env.DB.prepare(
      "SELECT original_text,author_kind,author_name FROM message WHERE id='legacy-email'",
    ).first(),
  ).toEqual({
    original_text: "Email answer",
    author_kind: "email",
    author_name: "operator@example.test",
  });
  expect(
    await env.DB.prepare(
      "SELECT original_text,author_kind FROM message WHERE id='legacy-customer'",
    ).first(),
  ).toEqual({ original_text: "Existing question", author_kind: null });
  expect(
    await env.DB.prepare(
      "SELECT latest_reply_cursor,last_customer_at,last_operator_at,last_agent_at FROM thread WHERE id='legacy-thread'",
    ).first(),
  ).toEqual({
    latest_reply_cursor: 1,
    last_customer_at: 500,
    last_operator_at: 1500,
    last_agent_at: null,
  });
  expect(await env.DB.prepare("SELECT count(*) n FROM agent_reply").first("n")).toBe(0);
  expect(await env.DB.prepare("SELECT count(*) n FROM agent_rate_limit").first("n")).toBe(0);
});

it("upgrades populated 0011 through 0013 preserving legacy tables, dropping queue_operator_email, and backfilling thread columns", async () => {
  await reset();
  await applyD1Migrations(
    env.DB,
    __D1_MIGRATIONS__.filter((migration) => migration.name < "0012"),
  );
  await seedTopology();
  await env.DB.prepare("UPDATE inbox SET email_config=? WHERE id=?")
    .bind(
      JSON.stringify({
        from: "support@example.test",
        name: "Example",
        replyDomain: "reply.example.test",
        unreadDelaySeconds: 600,
        operator: {
          forwardTo: "owner@example.test",
          allowedReplyFrom: ["owner@example.test"],
        },
      }),
      TEST_TOPOLOGY.inboxId,
    )
    .run();
  const visitorId = "vis_pre_0012";
  const threadId = "thread_pre_0012";
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO visitor(id,workspace_id,inbox_id,installation_id,email) VALUES (?,?,?,'inst_pre_0012','pre0012@example.test')",
    ).bind(visitorId, TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
    env.DB.prepare(
      "INSERT INTO thread(id,workspace_id,inbox_id,visitor_id,client_thread_id) VALUES (?,?,?,?,'client_pre_0012')",
    ).bind(threadId, TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, visitorId),
  ]);
  const customer = { threadId };
  const threadRow = { visitor_id: visitorId };

  const idempotencyKey = "pre-deploy-send-key";
  const identity = await agentTokenHash(JSON.stringify([TEST_TOPOLOGY.inboxId, idempotencyKey]));
  const sentMessageId = `msg_agent_${identity}`;
  const sentWorkflowId = `agent_${identity}`;
  const sentAcceptedAt = "2026-11-20T10:00:00.000Z";
  const preDeployRequest = {
    threadId: customer.threadId,
    text: "Pre-deploy answer",
    idempotencyKey,
    translate: "off",
    mode: "send",
  };
  const preDeployEnvelope = {
    schema: "respondkit.workflow-message/1",
    source: "agent",
    direction: "operator_to_customer",
    workspaceId: TEST_TOPOLOGY.workspaceId,
    inboxId: TEST_TOPOLOGY.inboxId,
    threadId: customer.threadId,
    visitorId: threadRow!.visitor_id,
    messageId: sentMessageId,
    workflowInstanceId: sentWorkflowId,
    acceptedAt: sentAcceptedAt,
    originalText: "Pre-deploy answer",
    replyTranslation: "off",
    replyTranslationRequest: "off",
    agent: { name: "Helper", mode: "send" },
  };
  const droppedDraftKey = "dropped-draft-key";
  const v1DroppedIdentity = await agentTokenHash(
    JSON.stringify([TEST_TOPOLOGY.inboxId, droppedDraftKey]),
  );
  const v1DroppedMessageId = `msg_agent_${v1DroppedIdentity}`;

  await env.DB.batch([
    env.DB.prepare(
      "UPDATE thread SET claimed_by='old-runner', claim_expires_at=9999999999999 WHERE id=?",
    ).bind(customer.threadId),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,original_text,customer_visible_text,client_message_id,accepted_at) VALUES ('cust-1',?,?,?,'wf-cust-1','customer_to_operator','Need help','Need help','client-1',1000)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO internal_note(id,workspace_id,inbox_id,thread_id,author_kind,author_name,kind,text,request_json,created_at) VALUES ('note-1',?,?,?,'agent','Helper','reasoning','Interleaved note','{}',1200)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,original_text,customer_visible_text,client_message_id,accepted_at) VALUES ('cust-2',?,?,?,'wf-cust-2','customer_to_operator','Unread before deploy','Unread before deploy','client-2',1400)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,mode,status,basis_row_id,created_at) VALUES (?,?,?,?,?,?,?,'send','approved',2,1500)",
    ).bind(
      sentMessageId,
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      customer.threadId,
      idempotencyKey,
      JSON.stringify(preDeployRequest),
      JSON.stringify(preDeployEnvelope),
    ),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,author_name,original_text,customer_visible_text,reply_translation,reply_translation_request,processing_status,customer_availability,accepted_at) VALUES (?,?,?,?,?,'operator_to_customer','agent','Helper','Pre-deploy answer','Pre-deploy answer','off','off','succeeded','available',1500)",
    ).bind(
      sentMessageId,
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      customer.threadId,
      sentWorkflowId,
    ),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,original_text,customer_visible_text,processing_status,customer_availability,accepted_at) VALUES ('op-reply-1',?,?,?,'wf-op-reply-1','operator_to_customer','operator','Operator reply','Operator reply','succeeded','available',1600)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,author_kind,original_text,customer_visible_text,processing_status,customer_availability,accepted_at) VALUES ('op-pending-1',?,?,?,'wf-op-pending-1','operator_to_customer','operator','Pending reply',NULL,'processing','pending',1650)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO customer_transcript_entry(workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at) VALUES (?,?,?,'cust-1',1,'available',1000)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO customer_transcript_entry(workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at) VALUES (?,?,?,'op-reply-1',1,'available',1600)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO internal_note(id,workspace_id,inbox_id,thread_id,author_kind,author_name,kind,text,request_json,created_at) VALUES ('note-2',?,?,?,'operator','Simon','steer','Trailing note','{}',1900)",
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId),
    env.DB.prepare(
      "INSERT INTO agent_reply(message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,mode,status,basis_row_id,created_at) VALUES (?,?,?,?,?,'{}','{}','draft','pending',2,1700)",
    ).bind(
      v1DroppedMessageId,
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      customer.threadId,
      droppedDraftKey,
    ),
    env.DB.prepare("INSERT INTO agent_ack VALUES (?,2)").bind(customer.threadId),
  ]);

  await applyD1Migrations(env.DB, __D1_MIGRATIONS__);

  const remainingTables = (
    await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{
      name: string;
    }>()
  ).results.map((r) => r.name);
  for (const preserved of [
    "discord_integration",
    "discord_thread",
    "discord_message",
    "discord_interaction",
    "discord_operator_allowlist",
    "message_translation",
    "translation_job",
    "translation_post",
    "reply_review",
    "translation_selection",
    "email_ingress",
    "operator_email_route",
    "operator_email_delivery",
    "customer_attachment_ingress",
  ]) {
    expect(remainingTables).toContain(preserved);
  }

  const remainingTriggers = (
    await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name").all<{
      name: string;
    }>()
  ).results.map((r) => r.name);
  expect(remainingTriggers).toEqual(["cancel_read_emails"]);

  const attachmentIndexes = (
    await env.DB.prepare("PRAGMA index_list(attachment)").all<{ name: string }>()
  ).results.map((i) => i.name);
  expect(attachmentIndexes).toContain("attachment_message_idx");

  const opReplyEntry = await env.DB.prepare(
    "SELECT row_id FROM customer_transcript_entry WHERE message_id='op-reply-1'",
  ).first<{ row_id: number }>();

  const backfilled = await env.DB.prepare(
    "SELECT latest_reply_cursor,last_customer_at,last_operator_at,last_agent_at FROM thread WHERE id=?",
  )
    .bind(customer.threadId)
    .first();
  expect(backfilled).toEqual({
    latest_reply_cursor: opReplyEntry!.row_id,
    last_customer_at: 1400,
    last_operator_at: 1650,
    last_agent_at: 1500,
  });

  const operatorDeliveryBefore = await env.DB.prepare(
    "SELECT count(*) n FROM operator_email_delivery",
  ).first<number>("n");

  const token = "migration-test-agent-token";
  const send = vi.fn().mockResolvedValue({ messageId: "provider-legacy-cfg" });
  const apiEnv = {
    ...createTestEnv({ EMAIL: { send } }),
    [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: await agentTokenHash(token),
    [`AGENT_NAME_${TEST_TOPOLOGY.inboxId}`]: "Helper",
  };
  const app = createHttpApp();

  const fromHandledCursor = await (
    await app.request(
      `/v1/agent/threads/${customer.threadId}?cursor=2`,
      { headers: { authorization: `Bearer ${token}` } },
      apiEnv,
    )
  ).json<{ messages: Array<{ id: string; rowId: number }>; through: string }>();
  expect(fromHandledCursor.messages.map((m) => ({ id: m.id, rowId: m.rowId }))).toEqual([
    { id: "cust-2", rowId: 3 },
    { id: sentMessageId, rowId: 4 },
    { id: "op-reply-1", rowId: 5 },
    { id: "op-pending-1", rowId: 6 },
  ]);
  expect(fromHandledCursor.through).toBe("6");

  await env.DB.prepare(
    "INSERT INTO message(id,workspace_id,inbox_id,thread_id,workflow_instance_id,direction,original_text,customer_visible_text,client_message_id,accepted_at) VALUES ('cust-post',?,?,?,'wf-cust-post','customer_to_operator','Follow up','Follow up','client-post',3000)",
  )
    .bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, customer.threadId)
    .run();
  expect(
    await env.DB.prepare("SELECT count(*) n FROM operator_email_delivery").first<number>("n"),
  ).toBe(operatorDeliveryBefore);

  const retry = await app.request(
    `/v1/agent/threads/${customer.threadId}/replies`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "Pre-deploy answer", idempotencyKey }),
    },
    apiEnv,
  );
  expect(retry.status).toBe(202);
  expect(await retry.json()).toMatchObject({ messageId: sentMessageId, status: "available" });

  const reused = await app.request(
    `/v1/agent/threads/${customer.threadId}/replies`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        text: "Fresh send reusing dropped key",
        idempotencyKey: droppedDraftKey,
      }),
    },
    apiEnv,
  );
  expect(reused.status).toBe(202);
  const reusedBody = await reused.json<{ messageId: string; status: string }>();
  expect(reusedBody.messageId).not.toBe(v1DroppedMessageId);
  expect(reusedBody.status).toBe("available");

  await env.DB.prepare("UPDATE email_delivery SET due_at=0").run();
  await deliverPendingEmails(apiEnv);
  expect(send).toHaveBeenCalledTimes(1);
});
