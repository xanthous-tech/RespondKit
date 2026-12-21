import {
  AttachmentV1Schema,
  SendMessageResponseV1Schema,
  UploadV1Schema,
} from "@respondkit/protocol";
import { env } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import { createCustomerFixture, createTestEnv, seedTopology, TEST_ORIGIN } from "../test/fixtures";
import { createHttpApp } from "./http";

beforeEach(() => seedTopology());

async function setup() {
  const user = await createCustomerFixture();
  const runtime = createTestEnv({
    ATTACHMENTS: (env as unknown as { ATTACHMENTS: R2Bucket }).ATTACHMENTS,
  });
  const app = createHttpApp();
  const headers = {
    origin: TEST_ORIGIN,
    authorization: `Bearer ${user.sessionToken}`,
    "content-type": "application/json",
  };
  async function call(path: string, body: unknown, method = "POST", token = user.sessionToken) {
    return app.request(
      path,
      {
        method,
        headers: { ...headers, authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      },
      runtime,
    );
  }
  const input = {
    clientUploadId: "test_upload",
    name: "sample.html",
    size: 3,
    contentType: "text/html",
  };
  const upload = UploadV1Schema.parse(await (await call("/v1/attachments", input)).json());
  return { user, runtime, app, headers, call, input, upload };
}

it("uploads all file types, claims them on send, and serves only safe downloads after send", async () => {
  const s = await setup();
  expect((await s.call(`/v1/attachments/${s.upload.id}/complete`, {})).status).toBe(409);
  const part = await s.app.request(
    `/v1/attachments/${s.upload.id}/parts/1`,
    { method: "PUT", headers: { ...s.headers, "content-length": "3" }, body: "abc" },
    s.runtime,
  );
  expect(part.status).toBe(200);
  const attachment = AttachmentV1Schema.parse(
    await (await s.call(`/v1/attachments/${s.upload.id}/complete`, {})).json(),
  );
  expect((await s.app.request(attachment.downloadUrl, {}, s.runtime)).status).toBe(404);
  const body = {
    clientMessageId: "cm_file",
    text: "Attached files",
    attachmentIds: [attachment.id],
  };
  const firstSend = await s.call(`/v1/threads/${s.user.threadId}/messages`, body);
  expect(firstSend.status).toBe(201);
  const firstParsed = SendMessageResponseV1Schema.parse(await firstSend.json());
  expect(firstParsed.acceptance.status).toBe("available");
  expect(firstParsed.acceptance.message?.attachments).toEqual([attachment]);

  const replay = await s.call(`/v1/threads/${s.user.threadId}/messages`, body);
  expect(replay.status).toBe(200);
  expect(SendMessageResponseV1Schema.parse(await replay.json())).toEqual(firstParsed);

  const download = await s.app.request(attachment.downloadUrl, {}, s.runtime);
  expect(download.headers.get("content-type")).toBe("application/octet-stream");
  expect(download.headers.get("content-disposition")).toContain("attachment;");
  expect(download.headers.get("x-content-type-options")).toBe("nosniff");
  expect(await download.text()).toBe("abc");

  const restored = UploadV1Schema.parse(await (await s.call("/v1/attachments", s.input)).json());
  expect(restored.completed).toEqual(attachment);
  expect(
    (await s.call(`/v1/threads/${s.user.threadId}/messages`, { ...body, text: "Changed" })).status,
  ).toBe(409);
  expect(
    (
      await s.call(`/v1/threads/${s.user.threadId}/messages`, {
        clientMessageId: "cm_reuse_attempt",
        text: "Reuse attachment",
        attachmentIds: [attachment.id],
      })
    ).status,
  ).toBe(409);
});

it("rejects cross-visitor uploads, unfinished files, duplicate IDs, and mutated metadata", async () => {
  const s = await setup();
  const other = await createCustomerFixture();
  expect(
    (await s.call(`/v1/attachments/${s.upload.id}/complete`, {}, "POST", other.sessionToken))
      .status,
  ).toBe(404);
  expect((await s.call("/v1/attachments", { ...s.input, name: "another.zip" })).status).toBe(409);
  expect(
    (
      await s.call(`/v1/threads/${s.user.threadId}/messages`, {
        clientMessageId: "bad",
        text: "Files",
        attachmentIds: [s.upload.id],
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await s.call(`/v1/threads/${s.user.threadId}/messages`, {
        clientMessageId: "bad",
        text: "Files",
        attachmentIds: [s.upload.id, s.upload.id],
      })
    ).status,
  ).toBe(400);
});

it("supports empty files and explicit cancellation without a retention timer", async () => {
  const s = await setup();
  const empty = UploadV1Schema.parse(
    await (
      await s.call("/v1/attachments", { ...s.input, clientUploadId: "empty", size: 0 })
    ).json(),
  );
  expect((await s.call(`/v1/attachments/${empty.id}/complete`, {})).status).toBe(200);
  expect((await s.call(`/v1/attachments/${s.upload.id}`, {}, "DELETE")).status).toBe(200);
  expect((await s.call(`/v1/attachments/${s.upload.id}/complete`, {})).status).toBe(409);
});
