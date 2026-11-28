const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const VALUES = new Map([...ALPHABET].map((char, index) => [char, index]));
VALUES.set("-", 62);
VALUES.set("_", 63);

// Runs of Base64 characters (standard or URL-safe), at least 4 long counting padding, not touching
// other Base64 characters, so words inside a sentence are their own candidates.
const CANDIDATE = /(?<![A-Za-z0-9+/_=-])(?:[A-Za-z0-9+/_-]{4,}={0,2}|[A-Za-z0-9+/_-]{2,3}={1,2})(?![A-Za-z0-9+/_=-])/g;
const MAX_CANDIDATE = 64 * 1024;

/// The bytes `text` encodes, or null when it is not valid Base64.
export const decodeBase64 = (text: string): Uint8Array | null => {
  const body = text.replace(/=+$/, "");
  if (body.length % 4 === 1 || text.length - body.length > 2) return null;
  const out = new Uint8Array(Math.floor((body.length * 3) / 4));
  let bits = 0;
  let buffer = 0;
  let at = 0;
  for (const char of body) {
    const value = VALUES.get(char);
    if (value === undefined) return null;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[at++] = (buffer >> bits) & 0xff;
    }
  }
  return out;
};

// Decoded text must read as text: no control characters besides tab and line breaks.
const READABLE = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f�]+$/;

const decodeText = (bytes: Uint8Array) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

/// Each Base64 run in `content` that decodes to readable UTF-8 text, in order.
export const findDecoded = (content: string): { encoded: string; decoded: string }[] => {
  const found: { encoded: string; decoded: string }[] = [];
  for (const [encoded] of content.matchAll(CANDIDATE)) {
    if (encoded.length > MAX_CANDIDATE) continue;
    const bytes = decodeBase64(encoded);
    const decoded = bytes && bytes.length > 0 ? decodeText(bytes) : null;
    if (decoded && READABLE.test(decoded) && decoded.trim()) found.push({ encoded, decoded });
  }
  return found;
};
