function runtimeCrypto(): Crypto {
  if (globalThis.crypto === undefined) {
    throw new Error("RespondKit requires the Web Crypto API");
  }
  return globalThis.crypto;
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    return undefined;
  }
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    return undefined;
  }
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await runtimeCrypto().subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Base64Url(domain: string, parts: readonly string[]): Promise<string> {
  const framed = new TextEncoder().encode(JSON.stringify([domain, ...parts]));
  const digest = await runtimeCrypto().subtle.digest("SHA-256", framed);
  return encodeBase64Url(new Uint8Array(digest));
}

export function hexToBytes(value: string): Uint8Array {
  const pairs = value.match(/../g);
  if (pairs === null) {
    return new Uint8Array(0);
  }
  return Uint8Array.from(pairs, (pair) => parseInt(pair, 16));
}

export function timingSafeEqualHex(leftHex: string, rightHex: string): boolean {
  const left = hexToBytes(leftHex);
  const right = hexToBytes(rightHex);
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  const subtle = runtimeCrypto().subtle as SubtleCrypto & {
    timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
  };
  return subtle.timingSafeEqual(left, right);
}

export function randomHexToken(blocks = 1): string {
  let token = "";
  for (let index = 0; index < blocks; index += 1) {
    token += runtimeCrypto().randomUUID().replaceAll("-", "");
  }
  return token;
}
