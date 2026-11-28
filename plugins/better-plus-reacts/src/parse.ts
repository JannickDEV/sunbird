export type PlusReact =
  | { depth: number; kind: "custom"; name: string; id: string }
  | { depth: number; kind: "unicode"; emoji: string }
  | { depth: number; kind: "named"; name: string };

export const MAX_DEPTH = 50;

// A standard emoji as the keyboard or Discord's autocomplete inserts it: pictographs with their
// joiners, variation selectors and skin tones, or a keycap like 1️⃣. No letters or spaces.
const isUnicodeEmoji = (text: string) => {
  if (!text || text.length > 32) return false;
  let pictograph = false;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code === 0x200d || code === 0xfe0f || (code >= 0xe0020 && code <= 0xe007f) || /[#*0-9]/.test(char)) continue;
    if (code !== 0x20e3 && code < 0x2100) return false;
    pictograph = true;
  }
  return pictograph;
};

/// The reaction a `+++:emoji:` message asks for, or null when it is not one.
export const parsePlusReact = (text: string): PlusReact | null => {
  const match = /^(\++)(\S+)$/.exec(text.trim());
  if (!match) return null;
  const depth = match[1].length;
  if (depth > MAX_DEPTH) return null;
  const emoji = match[2];

  const custom = /^<a?:(\w{2,32}):(\d{1,20})>$/.exec(emoji);
  if (custom) return { depth, kind: "custom", name: custom[1], id: custom[2] };
  const named = /^:(\w{1,32}):$/.exec(emoji);
  if (named) return { depth, kind: "named", name: named[1] };
  if (isUnicodeEmoji(emoji)) return { depth, kind: "unicode", emoji };
  return null;
};
