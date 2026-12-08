/**
 * Notes as bytes. The server keeps text; the plugin keeps a note's exact
 * bytes on disk (P4: byte for byte), so a byte-order mark and line endings
 * survive both ways. A file that isn't UTF-8 can't be sent as text and
 * doesn't sync.
 */

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** The note's text, or null when the file isn't valid UTF-8. */
export function decode(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export const encode = (text: string): Uint8Array => encoder.encode(text);

/** SHA-256 of the exact bytes, in hex (7.1). */
export async function hashBytes(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export const byteLength = (text: string) => encoder.encode(text).length;
