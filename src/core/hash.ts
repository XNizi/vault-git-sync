import { concatBytes, utf8 } from "./bytes";

function hex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function digest(algorithm: "SHA-1" | "SHA-256", data: Uint8Array): Promise<string> {
  return hex(await globalThis.crypto.subtle.digest(algorithm, data as BufferSource));
}

/**
 * Git blob id: SHA-1 of "blob <size>\0" + content bytes.
 * It equals the sha GitHub reports for the same file, so it is our checksum
 * everywhere: local scan, download verification, upload verification.
 */
export async function gitBlobSha(content: Uint8Array): Promise<string> {
  const header = utf8(`blob ${content.length}\0`);
  return digest("SHA-1", concatBytes([header, content]));
}

export async function sha256Hex(text: string): Promise<string> {
  return digest("SHA-256", utf8(text));
}
