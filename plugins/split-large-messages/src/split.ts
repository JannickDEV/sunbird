export type SplitMode = "characters" | "spaces" | "newlines";

function findSplitIndex(content: string, limit: number, mode: SplitMode): number {
  if (mode === "characters") return limit;

  const boundary = mode === "newlines" ? "\n" : " ";
  const preferred = content.lastIndexOf(boundary, limit - 1);
  if (preferred > 0) return preferred + boundary.length;
  if (mode === "newlines") {
    const space = content.lastIndexOf(" ", limit - 1);
    if (space > 0) return space + 1;
  }
  return limit;
}

/** Chunks of at most `limit` UTF-16 code units, which is how Discord counts its limit. */
export function splitMessage(content: string, limit: number, mode: SplitMode): string[] {
  if (limit < 1) return [];
  const chunks: string[] = [];
  let remaining = content;
  while (remaining.length > limit) {
    let index = findSplitIndex(remaining, limit, mode);
    // Never cut a surrogate pair in half, or both chunks end up with a broken character.
    const code = remaining.charCodeAt(index - 1);
    if (index > 1 && code >= 0xd800 && code <= 0xdbff) index--;
    chunks.push(remaining.slice(0, index));
    remaining = remaining.slice(index);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
