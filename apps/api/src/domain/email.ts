import type { AttachmentV1 } from "@respondkit/protocol";
import { decodeHTML } from "entities";

export function resolvePublicEmailUrl(
  publicApiUrl: string | undefined,
  path: string,
): string | null {
  try {
    return publicEmailUrl(publicApiUrl, path);
  } catch {
    return null;
  }
}

export function publicEmailUrl(publicApiUrl: string | undefined, path: string): string {
  if (!publicApiUrl) {
    throw new Error("PUBLIC_API_URL is required for email files");
  }
  const url = new URL(publicApiUrl);
  const validProtocol =
    url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost");
  if (
    !validProtocol ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error("PUBLIC_API_URL must be an HTTPS origin (or HTTP localhost)");
  }
  return new URL(path, url).href;
}

export function parseReplyAddress(
  address: string,
): { readonly token: string; readonly domain: string } | null {
  const match = /^reply\+([a-f0-9]{32})@(.+)$/i.exec(address);
  if (!match) {
    return null;
  }
  return {
    token: match[1]!.toLowerCase(),
    domain: match[2]!.toLowerCase(),
  };
}

export function isAutomatedEmail(headers: Headers): boolean {
  const autoSubmitted = headers.get("auto-submitted");
  return (
    (autoSubmitted !== null && autoSubmitted.toLowerCase() !== "no") ||
    /^(bulk|list|junk)$/i.test(headers.get("precedence") ?? "")
  );
}

export function isValidMessageId(sourceId: string | null): sourceId is string {
  return (
    sourceId !== null && sourceId.length > 0 && sourceId.length <= 998 && !/[\r\n]/.test(sourceId)
  );
}

export async function emailPreview(parsed: {
  readonly text?: string | undefined;
  readonly html?: string | undefined;
}): Promise<string> {
  let text = parsed.text?.trim();
  if (!text && parsed.html) {
    const parts: string[] = [];
    const response = new HTMLRewriter()
      .on("script,style,head,template", {
        element(element) {
          element.remove();
        },
      })
      .on("br,p,div,li,tr,h1,h2,h3", {
        element(element) {
          element.before("\n");
        },
      })
      .transform(new Response(parsed.html));
    await new HTMLRewriter()
      .onDocument({
        text(chunk) {
          parts.push(chunk.text);
        },
      })
      .transform(response)
      .text();
    text = decodeHTML(parts.join(""))
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  const preview = text || "Email with attached content.";
  if (preview.length <= 6000) {
    return preview;
  }
  return `${preview.slice(0, 5900)}\n\n[Email preview truncated.]`;
}

export function emailAttachmentLinks(serialized: string | null | undefined): string {
  const files = JSON.parse(serialized ?? "[]") as AttachmentV1[];
  return files.map((file) => `\n${file.name}: ${file.downloadUrl}`).join("");
}

export function customerEmailPreview(text: string): string {
  return text.replace(/operator\+[a-f0-9]{32}@[a-z0-9.-]+/gi, "[private operator reply address]");
}

export function formatReplyEmailSubject(inboxName: string, threadId: string): string {
  return `${inboxName} · Support ${threadId.slice(-8)}`;
}

export function formatReplyToAddress(token: string, replyDomain: string): string {
  return `reply+${token}@${replyDomain}`;
}

export function formatBatchedEmailText(
  rows: readonly { readonly body: string; readonly attachments: string | null }[],
): string {
  return rows.map((row) => row.body + emailAttachmentLinks(row.attachments)).join("\n\n—\n\n");
}
