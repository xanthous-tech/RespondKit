import type { Failure } from "./errors";
import { failureAnswers } from "./failure-response";

export interface FailureContext {
  readonly surface: "http" | "scheduled" | "email";
  readonly route?: string;
}

const safeRoute = /^\/[a-zA-Z0-9/_:*-]{0,120}$/;
const safeOperation = /^[a-zA-Z0-9._-]{1,64}$/;
const structuredCode = /^(?:D1|SQLITE|R2|E)_[A-Z0-9_]{1,60}$/;
const d1Message =
  /^(D1_[A-Z_]{1,40}): [^]*?(?:\b(SQLITE_[A-Z_]{1,40}))?(?: \(extended: [A-Z_]+\))?$/;
const r2Message = /^[a-zA-Z]{1,40}: [^\n]* \((\d{4,6})\)$/;
const errorName = /^[A-Za-z]{1,40}$/;
const stackFrame = /^\s*at (?:async )?([\w$.<>[\] ]{1,80}?)(?: \(|$)/;

function errorChain(cause: unknown): readonly Error[] {
  const chain: Error[] = [];
  let current = cause;
  while (current instanceof Error && chain.length < 5) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

function providerCodes(tag: Failure["_tag"], error: Error): readonly string[] {
  const code = "code" in error ? String(error.code) : "";
  const pattern = tag === "AttachmentError" ? r2Message : d1Message;
  const [, ...fromMessage] = pattern.exec(error.message) ?? [];
  return [structuredCode.test(code) ? code : undefined, ...fromMessage].filter(
    (found) => found !== undefined,
  );
}

function describeCause(failure: Failure): readonly string[] {
  return errorChain("cause" in failure ? failure.cause : undefined).map((error) => {
    const name = errorName.test(error.name) ? error.name : "Error";
    return [name, ...new Set(providerCodes(failure._tag, error))].join(" ");
  });
}

function defectFrames(failure: Failure): readonly string[] | undefined {
  if (failure._tag !== "Defect" || !(failure.cause instanceof Error)) {
    return undefined;
  }
  const { message, stack = "" } = failure.cause;
  if (!stack.includes(message)) {
    return [];
  }
  const lines = stack.slice(stack.indexOf(message) + message.length).split("\n");
  return lines.flatMap((line) => stackFrame.exec(line)?.[1] ?? []).slice(0, 5);
}

export function logFailure(failure: Failure, context: FailureContext): void {
  if (failureAnswers[failure._tag].status < 500) {
    return;
  }
  const operation = "operation" in failure ? failure.operation : "";
  const route = context.route ?? "";
  console.error(
    JSON.stringify({
      tag: failure._tag,
      surface: context.surface,
      route: safeRoute.test(route) ? route : null,
      operation: safeOperation.test(operation) ? operation : null,
      cause: describeCause(failure),
      frames: defectFrames(failure),
    }),
  );
}
