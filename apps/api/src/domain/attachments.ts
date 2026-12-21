const PART_SIZE_UNIT = 8 * 1024 * 1024;
const MAX_MULTIPART_PARTS = 10_000;

export interface AttachmentScope {
  readonly workspaceId: string;
  readonly inboxId: string;
  readonly visitorId: string;
}

export function calculateAttachmentPartSize(size: number): number {
  return Math.max(
    PART_SIZE_UNIT,
    Math.ceil(size / MAX_MULTIPART_PARTS / PART_SIZE_UNIT) * PART_SIZE_UNIT,
  );
}

export function expectedAttachmentPartLength(
  size: number,
  partSize: number,
  partNumber: number,
): number {
  return Math.min(partSize, size - (partNumber - 1) * partSize);
}

export function hasAllAttachmentParts(
  parts: readonly { readonly partNumber: number }[],
  size: number,
  partSize: number,
): boolean {
  return (
    parts.length === Math.ceil(size / partSize) &&
    parts.every((part, index) => part.partNumber === index + 1)
  );
}

export function attachmentObjectKey(scope: AttachmentScope, id: string): string {
  return `${scope.workspaceId}/${scope.inboxId}/${id}`;
}

export function sanitizeAttachmentFilename(filename: string | undefined, index: number): string {
  return (filename || `attachment-${index + 1}`)
    .replace(/[\r\n]/g, "_")
    .replaceAll(String.fromCharCode(0), "_")
    .slice(0, 255);
}

export function encodeAttachmentDisposition(filename: string): string {
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename).replace(/'/g, "%27")}`;
}

export function buildPublicFileHeaders(size: number, filename: string): Record<string, string> {
  return {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": encodeAttachmentDisposition(filename),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  };
}

export function buildAgentAttachmentHeaders(
  size: number,
  filename: string,
  contentType: string,
): Record<string, string> {
  return {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": encodeAttachmentDisposition(filename),
    "X-Attachment-Content-Type": contentType,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "private, no-store",
  };
}

export function buildEmailFileHeaders(size: number, filename: string): Record<string, string> {
  return {
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": `attachment; filename="${filename}"`,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  };
}
