import { applyD1Migrations, env, reset, type D1Migration } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { createTestEnv, seedTopology, TEST_TOPOLOGY } from "../test/fixtures";
import { runScheduledEmailDelivery } from "./backend/boundary";
import { sha256Hex } from "./domain/crypto";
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
  const latestLegacyOperatorCursor = await env.DB.prepare(
    `SELECT max(e.row_id) AS cursor
     FROM customer_transcript_entry e
     JOIN message m ON m.id = e.message_id
     WHERE e.thread_id = 'legacy-thread'
       AND e.event_kind = 'available'
       AND m.direction = 'operator_to_customer'`,
  ).first<{ cursor: number }>();
  expect(latestLegacyOperatorCursor?.cursor).toBeGreaterThanOrEqual(2);
  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability FROM message WHERE id='legacy-customer'",
    ).first(),
  ).toEqual({ processing_status: "succeeded", customer_availability: "available" });
  expect(
    await env.DB.prepare(
      "SELECT latest_reply_cursor,last_customer_at,last_operator_at,last_agent_at FROM thread WHERE id='legacy-thread'",
    ).first(),
  ).toEqual({
    latest_reply_cursor: latestLegacyOperatorCursor!.cursor,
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
  const identity = await sha256Hex(JSON.stringify([TEST_TOPOLOGY.inboxId, idempotencyKey]));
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
  const v1DroppedIdentity = await sha256Hex(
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
  expect(remainingTriggers).toEqual([
    "cancel_read_emails",
    "track_available_reply",
    "track_customer_message",
  ]);

  const attachmentIndexes = (
    await env.DB.prepare("PRAGMA index_list(attachment)").all<{ name: string }>()
  ).results.map((i) => i.name);
  expect(attachmentIndexes).toContain("attachment_message_idx");

  const latestOperatorCursor = await env.DB.prepare(
    `SELECT max(e.row_id) AS cursor
     FROM customer_transcript_entry e
     JOIN message m ON m.id = e.message_id
     WHERE e.thread_id = ?
       AND e.event_kind = 'available'
       AND m.direction = 'operator_to_customer'`,
  )
    .bind(customer.threadId)
    .first<{ cursor: number }>();

  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability,customer_visible_text FROM message WHERE id='op-pending-1'",
    ).first(),
  ).toEqual({
    processing_status: "succeeded",
    customer_availability: "available",
    customer_visible_text: "Pending reply",
  });

  const backfilled = await env.DB.prepare(
    "SELECT latest_reply_cursor,last_customer_at,last_operator_at,last_agent_at FROM thread WHERE id=?",
  )
    .bind(customer.threadId)
    .first();
  expect(backfilled).toEqual({
    latest_reply_cursor: latestOperatorCursor!.cursor,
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
    [`AGENT_TOKEN_${TEST_TOPOLOGY.inboxId}`]: await sha256Hex(token),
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
  await runScheduledEmailDelivery(apiEnv);
  expect(send).toHaveBeenCalledTimes(1);
});

it("promotes untranslated in-flight messages, fails translated in-flight replies, preserves failed customer rows, and materializes untranslated open agent_reply rows in 0013", async () => {
  await reset();
  await applyD1Migrations(
    env.DB,
    __D1_MIGRATIONS__.filter((migration) => migration.name < "0013"),
  );
  await seedTopology();

  const visitorId = "vis_0013_legacy";
  const openThreadId = "thr_0013_open";
  const closedThreadId = "thr_0013_closed";

  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO visitor(id,workspace_id,inbox_id,installation_id,email) VALUES (?,?,?,'inst_0013','legacy0013@example.test')",
    ).bind(visitorId, TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId),
    env.DB.prepare(
      "INSERT INTO thread(id,workspace_id,inbox_id,visitor_id,client_thread_id,status,created_at,updated_at,last_activity_at) VALUES (?,?,?,?,'ct_open','open',1000,1500,1500)",
    ).bind(openThreadId, TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, visitorId),
    env.DB.prepare(
      "INSERT INTO thread(id,workspace_id,inbox_id,visitor_id,client_thread_id,status,created_at,updated_at,last_activity_at,closed_at) VALUES (?,?,?,?,'ct_closed','closed',1000,1200,1200,1200)",
    ).bind(closedThreadId, TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, visitorId),
  ]);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO message(
        id,workspace_id,inbox_id,thread_id,client_message_id,workflow_instance_id,
        direction,original_text,customer_visible_text,operator_visible_text,
        accepted_at,processing_status,customer_availability,created_at,updated_at
      ) VALUES ('cust-processing',?,?,?,'cm_proc','wf_proc','customer_to_operator','In-flight question','In-flight question',NULL,2000,'processing','available',2000,2000)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO customer_transcript_entry(
        workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at
      ) VALUES (?,?,?,'cust-processing',1,'processing',2000)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO message(
        id,workspace_id,inbox_id,thread_id,client_message_id,workflow_instance_id,
        direction,original_text,customer_visible_text,operator_visible_text,
        accepted_at,processing_status,customer_availability,created_at,updated_at
      ) VALUES ('cust-retrying',?,?,?,'cm_retry','wf_retry','customer_to_operator','Retrying question','Retrying question',NULL,2100,'retrying','available',2100,2100)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO message(
        id,workspace_id,inbox_id,thread_id,client_message_id,workflow_instance_id,
        direction,original_text,customer_visible_text,operator_visible_text,
        accepted_at,processing_status,customer_availability,failure_stage,failure_code,created_at,updated_at
      ) VALUES ('cust-failed',?,?,?,'cm_fail','wf_fail','customer_to_operator','Failed question','Failed question',NULL,2200,'failed','available','discord_projection','discord_500',2200,2200)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO customer_transcript_entry(
        workspace_id,inbox_id,thread_id,message_id,processing_generation,event_kind,event_at
      ) VALUES (?,?,?,'cust-failed',1,'failed',2200)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO message(
        id,workspace_id,inbox_id,thread_id,workflow_instance_id,
        direction,author_kind,original_text,reply_translation,reply_translation_request,
        customer_visible_text,operator_visible_text,
        accepted_at,processing_status,customer_availability,created_at,updated_at
      ) VALUES ('op-untranslated',?,?,?,'wf_op_raw','operator_to_customer','operator','Direct operator reply','off','off',NULL,'Direct operator reply',2300,'processing','pending',2300,2300)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO message(
        id,workspace_id,inbox_id,thread_id,workflow_instance_id,
        direction,author_kind,original_text,reply_translation,reply_translation_request,
        customer_visible_text,operator_visible_text,
        accepted_at,processing_status,customer_availability,created_at,updated_at
      ) VALUES ('op-translated',?,?,?,'wf_op_si','operator_to_customer','operator','Needs Sinhala translation','Sinhala','Sinhala',NULL,'Needs Sinhala translation',2400,'processing','pending',2400,2400)`,
    ).bind(TEST_TOPOLOGY.workspaceId, TEST_TOPOLOGY.inboxId, openThreadId),
    env.DB.prepare(
      `INSERT INTO agent_reply(
        message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at
      ) VALUES ('msg_agent_open_untranslated',?,?,?,'idem_open_raw',?,?,2600)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      openThreadId,
      JSON.stringify({
        threadId: openThreadId,
        text: "Unmaterialized agent reply",
        translate: "off",
      }),
      JSON.stringify({
        originalText: "Unmaterialized agent reply",
        replyTranslation: "off",
        replyTranslationRequest: "off",
        agent: { name: "LegacyBot" },
      }),
    ),
    env.DB.prepare(
      `INSERT INTO agent_reply(
        message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at
      ) VALUES ('msg_agent_open_translated',?,?,?,'idem_open_si',?,?,2700)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      openThreadId,
      JSON.stringify({
        threadId: openThreadId,
        text: "Do not publish untranslated",
        translate: "Sinhala",
      }),
      JSON.stringify({
        originalText: "Do not publish untranslated",
        replyTranslation: "Sinhala",
        replyTranslationRequest: "Sinhala",
        agent: { name: "LegacyBot" },
      }),
    ),
    env.DB.prepare(
      `INSERT INTO agent_reply(
        message_id,workspace_id,inbox_id,thread_id,idempotency_key,request_json,envelope,created_at
      ) VALUES ('msg_agent_closed_untranslated',?,?,?,'idem_closed_raw',?,?,2800)`,
    ).bind(
      TEST_TOPOLOGY.workspaceId,
      TEST_TOPOLOGY.inboxId,
      closedThreadId,
      JSON.stringify({
        threadId: closedThreadId,
        text: "Closed thread reply",
        translate: "off",
      }),
      JSON.stringify({
        originalText: "Closed thread reply",
        replyTranslation: "off",
        agent: { name: "LegacyBot" },
      }),
    ),
  ]);

  await applyD1Migrations(env.DB, __D1_MIGRATIONS__);

  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability,customer_visible_text,operator_visible_text,failure_stage,failure_code FROM message WHERE id='cust-processing'",
    ).first(),
  ).toEqual({
    processing_status: "succeeded",
    customer_availability: "available",
    customer_visible_text: "In-flight question",
    operator_visible_text: "In-flight question",
    failure_stage: null,
    failure_code: null,
  });
  expect(
    await env.DB.prepare(
      "SELECT event_kind FROM customer_transcript_entry WHERE message_id='cust-processing' ORDER BY row_id",
    ).all(),
  ).toMatchObject({
    results: [{ event_kind: "processing" }, { event_kind: "available" }],
  });

  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability,operator_visible_text FROM message WHERE id='cust-retrying'",
    ).first(),
  ).toEqual({
    processing_status: "succeeded",
    customer_availability: "available",
    operator_visible_text: "Retrying question",
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM customer_transcript_entry WHERE message_id='cust-retrying' AND event_kind='available'",
    ).first("n"),
  ).toBe(1);

  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability,failure_stage,failure_code FROM message WHERE id='cust-failed'",
    ).first(),
  ).toEqual({
    processing_status: "failed",
    customer_availability: "available",
    failure_stage: "discord_projection",
    failure_code: "discord_500",
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM customer_transcript_entry WHERE message_id='cust-failed' AND event_kind='available'",
    ).first("n"),
  ).toBe(0);

  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability,customer_visible_text,operator_visible_text FROM message WHERE id='op-untranslated'",
    ).first(),
  ).toEqual({
    processing_status: "succeeded",
    customer_availability: "available",
    customer_visible_text: "Direct operator reply",
    operator_visible_text: "Direct operator reply",
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM customer_transcript_entry WHERE message_id='op-untranslated' AND event_kind='available'",
    ).first("n"),
  ).toBe(1);

  expect(
    await env.DB.prepare(
      "SELECT processing_status,customer_availability,customer_visible_text,failure_stage,failure_code FROM message WHERE id='op-translated'",
    ).first(),
  ).toEqual({
    processing_status: "failed",
    customer_availability: "not_available",
    customer_visible_text: null,
    failure_stage: "translation",
    failure_code: "translation_removed",
  });
  expect(
    await env.DB.prepare(
      "SELECT count(*) n FROM customer_transcript_entry WHERE message_id='op-translated' AND event_kind='available'",
    ).first("n"),
  ).toBe(0);

  expect(
    await env.DB.prepare(
      "SELECT author_kind,author_name,original_text,customer_visible_text,operator_visible_text,processing_status,customer_availability,accepted_at FROM message WHERE id='msg_agent_open_untranslated'",
    ).first(),
  ).toEqual({
    author_kind: "agent",
    author_name: "LegacyBot",
    original_text: "Unmaterialized agent reply",
    customer_visible_text: "Unmaterialized agent reply",
    operator_visible_text: "Unmaterialized agent reply",
    processing_status: "succeeded",
    customer_availability: "available",
    accepted_at: 2600,
  });
  const agentEntry = await env.DB.prepare(
    "SELECT row_id FROM customer_transcript_entry WHERE message_id='msg_agent_open_untranslated' AND event_kind='available'",
  ).first<{ row_id: number }>();
  expect(agentEntry?.row_id).toBeGreaterThan(0);

  expect(
    await env.DB.prepare("SELECT id FROM message WHERE id='msg_agent_open_translated'").first(),
  ).toBeNull();
  expect(
    await env.DB.prepare("SELECT id FROM message WHERE id='msg_agent_closed_untranslated'").first(),
  ).toBeNull();

  const openThread = await env.DB.prepare(
    "SELECT latest_reply_cursor,last_customer_at,last_operator_at,last_agent_at,last_activity_at,updated_at FROM thread WHERE id=?",
  )
    .bind(openThreadId)
    .first();
  expect(openThread).toEqual({
    latest_reply_cursor: agentEntry!.row_id,
    last_customer_at: 2200,
    last_operator_at: 2300,
    last_agent_at: 2600,
    last_activity_at: 2600,
    updated_at: 2600,
  });
});
