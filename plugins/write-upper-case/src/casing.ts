// A sentence ends at . ! or ?, optionally followed by closing quotes or brackets, then whitespace.
const SENTENCE_END = /[.!?]+['")\]]*\s+/g;

export const parseBlocked = (list: string) =>
  list.split(",").map((word) => word.trim().toLowerCase()).filter(Boolean);

/// `text` with each sentence's first character in upper case, except sentences starting with a
/// blocked word.
export const capitalizeSentences = (text: string, blocked: string[]) => {
  const starts = [0];
  for (const match of text.matchAll(SENTENCE_END)) starts.push((match.index ?? 0) + match[0].length);

  let out = "";
  let at = 0;
  for (const start of starts) {
    if (start >= text.length) break;
    out += text.slice(at, start);
    const rest = text.slice(start).toLowerCase();
    out += blocked.some((word) => rest.startsWith(word)) ? text[start] : text[start].toUpperCase();
    at = start + 1;
  }
  return out + text.slice(at);
};
