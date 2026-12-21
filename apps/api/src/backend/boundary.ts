import { Cause, Effect, Exit, Layer } from "effect";

import type { Env, IncomingEmail } from "../env";
import { Defect, type Failure } from "./errors";
import { logFailure } from "./failure-log";
import { applyCorsToResponse, failureMessage, failureResponse } from "./failure-response";
import { deliverPendingEmails, receiveThreadEmail } from "./operations/email";
import { AgentRepo } from "./repositories/agent";
import { AttachmentsRepo } from "./repositories/attachments";
import { ConversationsRepo } from "./repositories/conversations";
import { EmailRepo } from "./repositories/email";
import { WorkspacesRepo } from "./repositories/workspaces";
import { ActivityClient } from "./services/activity-client";
import { AttachmentsStore } from "./services/attachments-store";
import { Db } from "./services/db";
import { EmailSender } from "./services/email-sender";
import { RequestCors } from "./services/request-cors";
import { RuntimeConfig } from "./services/runtime-config";

export type BackendServices =
  | RuntimeConfig
  | RequestCors
  | AttachmentsStore
  | EmailSender
  | ActivityClient
  | WorkspacesRepo
  | ConversationsRepo
  | AgentRepo
  | AttachmentsRepo
  | EmailRepo;

function requestFailure(cause: Cause.Cause<Failure>): Failure {
  const reasons = cause.reasons;
  if (reasons.every(Cause.isFailReason) && reasons[0]) {
    return reasons[0].error;
  }
  return new Defect({ cause: reasons.find(Cause.isDieReason)?.defect ?? Cause.squash(cause) });
}

type RunResult<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly failure: Failure };

async function run<A>(action: Effect.Effect<A, Failure>): Promise<RunResult<A>> {
  const exit = await Effect.runPromiseExit(action);
  return Exit.isSuccess(exit)
    ? { ok: true, value: exit.value }
    : { ok: false, failure: requestFailure(exit.cause) };
}

function applyResponseHeaders(
  response: Response,
  options: {
    readonly corsOrigin?: string | undefined;
    readonly cacheControl?: string | undefined;
  },
): Response {
  const withCors = applyCorsToResponse(response, options.corsOrigin);
  if (options.cacheControl === undefined) {
    return withCors;
  }
  const headers = new Headers(withCors.headers);
  if (!headers.has("cache-control")) {
    headers.set("cache-control", options.cacheControl);
  }
  return new Response(withCors.body, {
    status: withCors.status,
    statusText: withCors.statusText,
    headers,
  });
}

export function buildBackendLayer(
  env: Env,
  onCorsOrigin?: (origin: string) => void,
): Layer.Layer<BackendServices> {
  const dbLayer = Db.layer(env.DB);
  const repos = Layer.mergeAll(
    WorkspacesRepo.layer,
    ConversationsRepo.layer,
    AgentRepo.layer,
    AttachmentsRepo.layer,
    EmailRepo.layer,
  ).pipe(Layer.provide(dbLayer));

  return Layer.mergeAll(
    RuntimeConfig.layer(env),
    RequestCors.layer(onCorsOrigin),
    AttachmentsStore.layer(env.ATTACHMENTS),
    EmailSender.layer(env.EMAIL),
    ActivityClient.layer(),
    repos,
  );
}

export async function runHttpWithLayer<R>(
  options: {
    readonly route: string;
    readonly cacheControl?: string;
  },
  buildEffect: () => Effect.Effect<Response, Failure, R>,
  buildLayer: (onCorsOrigin: (origin: string) => void) => Layer.Layer<NoInfer<R>, Failure>,
): Promise<Response> {
  let corsOrigin: string | undefined;
  const result = await run(
    Effect.suspend(() =>
      buildEffect().pipe(
        Effect.provide(
          buildLayer((origin) => {
            corsOrigin = origin;
          }),
        ),
      ),
    ),
  );
  if (result.ok) {
    return applyResponseHeaders(result.value, {
      corsOrigin,
      cacheControl: options.cacheControl,
    });
  }
  logFailure(result.failure, { surface: "http", route: options.route });
  return failureResponse(result.failure, {
    corsOrigin,
    cacheControl: options.cacheControl,
  });
}

export function respondHttp(
  env: Env,
  options: {
    readonly route: string;
    readonly cacheControl?: string;
  },
  buildEffect: () => Effect.Effect<Response, Failure, BackendServices>,
): Promise<Response> {
  return runHttpWithLayer(options, buildEffect, (onCorsOrigin) =>
    buildBackendLayer(env, onCorsOrigin),
  );
}

export async function runScheduledEmailDelivery(env: Env): Promise<void> {
  const result = await run(
    Effect.suspend(() => deliverPendingEmails().pipe(Effect.provide(buildBackendLayer(env)))),
  );
  if (!result.ok) {
    logFailure(result.failure, { surface: "scheduled" });
    return Promise.reject(new Error(failureMessage(result.failure)));
  }
}

export async function runInboundThreadEmail(message: IncomingEmail, env: Env): Promise<void> {
  const result = await run(
    Effect.suspend(() => receiveThreadEmail(message).pipe(Effect.provide(buildBackendLayer(env)))),
  );
  if (!result.ok) {
    logFailure(result.failure, { surface: "email" });
    return Promise.reject(new Error(failureMessage(result.failure)));
  }
}
