import { it } from "@effect/vitest";
import { Cause, Context, Effect, Layer } from "effect";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import { createTestEnv } from "../../test/fixtures";
import worker from "../index";
import { runHttpWithLayer, runInboundThreadEmail, runScheduledEmailDelivery } from "./boundary";
import {
  ActivityError,
  AttachmentError,
  Conflict,
  Defect,
  EmailError,
  Forbidden,
  InvalidRequest,
  NotFound,
  RateLimited,
  StorageError,
  Unauthorized,
  Unavailable,
  type Failure,
} from "./errors";
import { failureBody, failureResponse } from "./failure-response";
import { RequestCors } from "./services/request-cors";

const privateSecret = "secret_token_do_not_log_or_expose";

class RequestLabel extends Context.Service<RequestLabel, string>()("test/RequestLabel") {}

function observeErrorLog() {
  return vi.spyOn(console, "error").mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Effect HTTP and background boundary", () => {
  it("runs concurrent requests with isolated layers and CORS headers", async () => {
    const log = observeErrorLog();
    const runOne = (label: string, origin: string) =>
      runHttpWithLayer(
        { route: "/v1/threads", cacheControl: "private, no-store" },
        () =>
          Effect.gen(function* () {
            const cors = yield* RequestCors;
            yield* cors.setAllowedOrigin(origin);
            const value = yield* RequestLabel;
            return Response.json({ value });
          }),
        (onCorsOrigin) =>
          Layer.mergeAll(Layer.succeed(RequestLabel, label), RequestCors.layer(onCorsOrigin)),
      );

    const [first, second] = await Promise.all([
      runOne("alpha", "https://alpha.example.test"),
      runOne("beta", "https://beta.example.test"),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get("access-control-allow-origin")).toBe("https://alpha.example.test");
    expect(second.headers.get("access-control-allow-origin")).toBe("https://beta.example.test");
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    expect(await first.json()).toEqual({ value: "alpha" });
    expect(await second.json()).toEqual({ value: "beta" });
    expect(log).not.toHaveBeenCalled();
  });

  it("preserves CORS headers on errors after origin authorization and omits them before", async () => {
    const log = observeErrorLog();
    const authorizedError = await runHttpWithLayer(
      { route: "/v1/threads", cacheControl: "private, no-store" },
      () =>
        Effect.gen(function* () {
          const cors = yield* RequestCors;
          yield* cors.setAllowedOrigin("https://allowed.example.test");
          return yield* new Unauthorized({ message: "Session expired" });
        }),
      (onCorsOrigin) => RequestCors.layer(onCorsOrigin),
    );
    expect(authorizedError.status).toBe(401);
    expect(authorizedError.headers.get("access-control-allow-origin")).toBe(
      "https://allowed.example.test",
    );
    expect(authorizedError.headers.get("cache-control")).toBe("private, no-store");
    expect(await authorizedError.json()).toEqual({
      error: { code: "unauthorized", message: "Session expired", retryable: false },
    });

    const unauthorizedOrigin = await runHttpWithLayer(
      { route: "/v1/threads" },
      () => Effect.fail(new Forbidden({ message: "This Origin is not allowed for the inbox" })),
      (onCorsOrigin) => RequestCors.layer(onCorsOrigin),
    );
    expect(unauthorizedOrigin.status).toBe(403);
    expect(unauthorizedOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it("maps every closed Failure tag to safe ApiErrorResponseV1 responses without leaking causes", async () => {
    const cases: readonly [Failure, number, string, boolean][] = [
      [new Unauthorized({ message: "Auth needed" }), 401, "unauthorized", false],
      [new Forbidden({ message: "Origin blocked" }), 403, "forbidden", false],
      [new NotFound({ message: "Missing thread" }), 404, "not_found", false],
      [new Conflict({ message: "Already closed" }), 409, "conflict", false],
      [new InvalidRequest({ message: "Bad payload" }), 400, "invalid_request", false],
      [new RateLimited({ message: "Slow down" }), 429, "rate_limited", true],
      [new Unavailable({ message: "R2 missing" }), 503, "unavailable", true],
      [
        new StorageError({ operation: "db.query", cause: new Error(privateSecret) }),
        503,
        "unavailable",
        true,
      ],
      [
        new AttachmentError({ operation: "r2.get", cause: new Error(privateSecret) }),
        503,
        "unavailable",
        true,
      ],
      [new ActivityError({ message: "PostHog unavailable" }), 503, "unavailable", true],
      [
        new EmailError({ operation: "email.send", cause: new Error(privateSecret) }),
        503,
        "unavailable",
        true,
      ],
      [new Defect({ cause: new Error(privateSecret) }), 500, "internal_error", true],
    ];

    for (const [failure, expectedStatus, expectedCode, expectedRetryable] of cases) {
      const response = failureResponse(failure);
      expect(response.status).toBe(expectedStatus);
      const body = await response.json();
      expect(body).toEqual(failureBody(failure));
      expect(body).toEqual({
        error: {
          code: expectedCode,
          message: expect.any(String),
          retryable: expectedRetryable,
        },
      });
      expect(JSON.stringify(body)).not.toContain(privateSecret);
    }
  });

  it("logs only allowlisted fields and omits unsafe route or operation values", async () => {
    const log = observeErrorLog();
    const safeResponse = await runHttpWithLayer(
      { route: "/v1/threads/:threadId/messages" },
      () =>
        Effect.fail(
          new StorageError({ operation: "conversations.insert", cause: new Error(privateSecret) }),
        ),
      () => Layer.empty,
    );
    expect(safeResponse.status).toBe(503);

    const unsafeResponse = await runHttpWithLayer(
      { route: `/v1/files/${privateSecret}?email=user@example.com` },
      () =>
        Effect.fail(
          new StorageError({
            operation: `bad op ${privateSecret}`,
            cause: new Error(privateSecret),
          }),
        ),
      () => Layer.empty,
    );
    expect(unsafeResponse.status).toBe(503);
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          tag: "StorageError",
          surface: "http",
          route: "/v1/threads/:threadId/messages",
          operation: "conversations.insert",
          cause: ["Error"],
        }),
      ],
      [
        JSON.stringify({
          tag: "StorageError",
          surface: "http",
          route: null,
          operation: null,
          cause: ["Error"],
        }),
      ],
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(privateSecret);
  });

  it("says why storage failed without the SQL, its values or the customer's text", async () => {
    const log = observeErrorLog();
    const driver = new Error(
      `D1_ERROR: UNIQUE constraint failed: visitor.email ${privateSecret}: SQLITE_CONSTRAINT`,
    );
    const customerText = `${privateSecret} code (482910) E_CUSTOMER_REF D1_NOTE\n    at MyStreet (home)`;
    const cause = new Error(`Failed query: insert into visitor params: ${customerText}`, {
      cause: driver,
    });
    await runHttpWithLayer(
      { route: "/v1/threads" },
      () => Effect.fail(new StorageError({ operation: "workspaces.upsertVisitor", cause })),
      () => Layer.empty,
    );
    const crash = await runHttpWithLayer(
      { route: "/v1/threads" },
      () =>
        Effect.sync(function explode() {
          return (undefined as unknown as { missing: () => Response }).missing();
        }),
      () => Layer.empty,
    );
    expect(crash.status).toBe(500);
    const [storage, defect] = log.mock.calls.map(
      ([line]) => JSON.parse(String(line)) as { cause: string[]; frames?: string[] },
    );
    expect(storage?.cause).toEqual(["Error", "Error D1_ERROR SQLITE_CONSTRAINT"]);
    expect(defect?.cause).toEqual(["TypeError"]);
    expect(defect?.frames?.length).toBeGreaterThan(0);
    await runHttpWithLayer(
      { route: "/v1/threads" },
      () => Effect.promise(() => Promise.reject(new TypeError(customerText))),
      () => Layer.empty,
    );
    await runHttpWithLayer(
      { route: "/v1/threads" },
      () =>
        Effect.fail(
          new EmailError({
            operation: "email.send",
            cause: Object.assign(new Error(customerText), { code: "E_SENDER_NOT_VERIFIED" }),
          }),
        ),
      () => Layer.empty,
    );
    await runHttpWithLayer(
      { route: "/v1/threads" },
      () =>
        Effect.fail(
          new AttachmentError({
            operation: "r2.put",
            cause: new Error("put: We encountered an internal error. Please try again. (10001)"),
          }),
        ),
      () => Layer.empty,
    );
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines[3]).toContain("E_SENDER_NOT_VERIFIED");
    expect(lines[4]).toContain("10001");
    for (const leaked of [privateSecret, "482910", "E_CUSTOMER_REF", "D1_NOTE", "MyStreet"]) {
      expect(lines.join("\n")).not.toContain(leaked);
    }
  });

  it("handles layer acquisition failures before the operation executes", async () => {
    const log = observeErrorLog();
    const executed = vi.fn();
    const response = await runHttpWithLayer(
      { route: "/v1/threads" },
      () =>
        Effect.gen(function* () {
          const label = yield* RequestLabel;
          executed(label);
          return Response.json({ label });
        }),
      () =>
        Layer.effect(
          RequestLabel,
          Effect.fail(
            new StorageError({ operation: "layer.init", cause: new Error(privateSecret) }),
          ),
        ),
    );
    expect(response.status).toBe(503);
    expect(executed).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          tag: "StorageError",
          surface: "http",
          route: "/v1/threads",
          operation: "layer.init",
          cause: ["Error"],
        }),
      ],
    ]);
  });

  it.each([
    [
      "synchronous construction throw",
      () => {
        throw new Error(privateSecret);
      },
    ],
    ["JSON serialization defect", () => Effect.sync(() => Response.json(1n))],
    ["interruption", () => Effect.interrupt],
    [
      "typed failure combined with defect",
      () =>
        Effect.failCause(
          Cause.combine(
            Cause.fail(new Unauthorized({ message: "Denied" })),
            Cause.die(privateSecret),
          ),
        ),
    ],
  ] as const)("maps %s to Defect without leaking internal details", async (_, buildEffect) => {
    const log = observeErrorLog();
    const response = await runHttpWithLayer(
      { route: "/v1/threads" },
      buildEffect,
      () => Layer.empty,
    );
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      error: {
        code: "internal_error",
        message: "RespondKit could not process the request",
        retryable: true,
      },
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
      tag: "Defect",
      surface: "http",
      route: "/v1/threads",
      operation: null,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(privateSecret);
  });

  it("logs safely and rejects when scheduled or email boundaries hit storage failures", async () => {
    const log = observeErrorLog();
    const brokenDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          first: async () => {
            throw new Error(privateSecret);
          },
          all: async () => {
            throw new Error(privateSecret);
          },
          run: async () => {
            throw new Error(privateSecret);
          },
        };
      },
      batch: async () => {
        throw new Error(privateSecret);
      },
    } as unknown as D1Database;

    const brokenEnv = createTestEnv({
      DB: brokenDb,
      EMAIL: { send: vi.fn().mockResolvedValue({ messageId: "ok" }) },
    });

    await expect(runScheduledEmailDelivery(brokenEnv)).rejects.toThrow(
      "RespondKit storage is temporarily unavailable.",
    );
    await expect(
      runInboundThreadEmail(
        {
          from: "alice@example.test",
          to: `reply+${"a".repeat(32)}@reply.example.test`,
          headers: new Headers({ "message-id": "<id@example.test>" }),
          raw: new Response("hello").body!,
          rawSize: 5,
          setReject: vi.fn(),
        },
        brokenEnv,
      ),
    ).rejects.toThrow("RespondKit storage is temporarily unavailable.");

    expect(JSON.stringify(log.mock.calls)).not.toContain(privateSecret);
  });

  it("wires the Worker entrypoint fetch and scheduled handlers cleanly", async () => {
    const apiEnv = createTestEnv();
    const health = await worker.fetch(new Request("https://api.example.test/health"), apiEnv);
    expect(health.status).toBe(200);
    await expect(worker.scheduled({} as ScheduledController, apiEnv)).resolves.toBeUndefined();
  });
});
