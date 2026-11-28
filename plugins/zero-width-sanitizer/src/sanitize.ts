// Characters used to fingerprint copied text. U+200D also joins emoji sequences, so it is kept
// between two pictographs (or a pictograph's variation selector or skin tone and the next one).
const INVISIBLE = /[​‌‎‏‪-‮⁠-⁤⁪-⁯﻿­]/g;
const JOINER = /‍/g;
const PICTOGRAPH_BEFORE = /[\p{Extended_Pictographic}️\u{1F3FB}-\u{1F3FF}]$/u;
const PICTOGRAPH_AFTER = /^\p{Extended_Pictographic}/u;

export function sanitize(text: string): string {
  const stripped = text.replace(INVISIBLE, "");
  return stripped.replace(JOINER, (joiner, at: number, whole: string) =>
    PICTOGRAPH_BEFORE.test(whole.slice(Math.max(0, at - 2), at)) && PICTOGRAPH_AFTER.test(whole.slice(at + 1, at + 3)) ? joiner : "",
  );
}
