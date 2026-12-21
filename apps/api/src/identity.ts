import {
  ClientSessionIdSchema,
  ThreadIdSchema,
  VisitorIdSchema,
  type ClientThreadId,
  type InboxId,
  type ThreadId,
  type VisitorId,
  type WorkspaceId,
} from "@respondkit/protocol";

function runtimeCrypto(): Crypto {
  if (globalThis.crypto === undefined) {
    throw new Error("RespondKit requires the Web Crypto API");
  }
  return globalThis.crypto;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function digest(domain: string, parts: readonly string[]): Promise<string> {
  const framed = new TextEncoder().encode(JSON.stringify([domain, ...parts]));
  return base64Url(new Uint8Array(await runtimeCrypto().subtle.digest("SHA-256", framed)));
}

export async function deriveVisitorId(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly installationId: string;
}): Promise<VisitorId> {
  return VisitorIdSchema.parse(
    `visitor_${await digest("respondkit/visitor/v1", [
      input.workspaceId,
      input.inboxId,
      input.installationId,
    ])}`,
  );
}

export async function deriveThreadId(input: {
  readonly workspaceId: WorkspaceId;
  readonly inboxId: InboxId;
  readonly visitorId: VisitorId;
  readonly clientThreadId: ClientThreadId;
}): Promise<ThreadId> {
  return ThreadIdSchema.parse(
    `thread_${await digest("respondkit/thread/v1", [
      input.workspaceId,
      input.inboxId,
      input.visitorId,
      input.clientThreadId,
    ])}`,
  );
}

export function createClientSessionId() {
  return ClientSessionIdSchema.parse(`session_${runtimeCrypto().randomUUID().replaceAll("-", "")}`);
}
