import { ENGLISH_CONTRACTIONS, ENGLISH_SPELLING, ITALIAN, SLANG } from "./words";

export interface Rule {
  pattern: RegExp;
  replacement: string;
}

export interface Options {
  enableEnglish: boolean;
  enableItalian: boolean;
  fixItalianAccents: boolean;
  fixContractions: boolean;
  fixSpelling: boolean;
  expandSlang: boolean;
  fixSpaces: boolean;
  fixPunctuation: boolean;
  fixCapitalization: boolean;
  addPeriod: boolean;
}

const PROTECTED = /```[\s\S]*?```|`[^`\n]*`|https?:\/\/[^\s<]+|www\.[^\s<]+|<a?:\w+:\d+>|<[@#&]!?[0-9]+>|<\/[\w -]+:\d+>|<t:-?\d+(?::[tTdDfFR])?>|@everyone|@here/g;
const RESTORE = /(\d+)/g;
export const WORD = /[A-Za-z]{5,16}/g;
const BOUNDARY = "A-Za-zÀ-ÿ0-9_";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const wordRule = (word: string, replacement: string): Rule => ({
  pattern: new RegExp(`(?<![${BOUNDARY}])${escape(word)}(?![${BOUNDARY}])`, "gi"),
  replacement,
});

const rules = (words: Record<string, string>) => Object.entries(words).map(([word, to]) => wordRule(word, to));

const CONTRACTION_RULES = rules(ENGLISH_CONTRACTIONS);
const SPELLING_RULES = rules(ENGLISH_SPELLING);
const SLANG_RULES = rules(SLANG);
const ITALIAN_RULES = rules(ITALIAN);

const PUNCTUATION_RULES: Rule[] = [
  { pattern: /\.{3,}/g, replacement: "..." },
  { pattern: /!!+/g, replacement: "!" },
  { pattern: /\?\?+/g, replacement: "?" },
  { pattern: /,,+/g, replacement: "," },
  // Leaves the space before emoticons such as ":=)", ":)", ":D" or ";-P".
  { pattern: /\s+([.!?,;:])(?![-=^']?[()[\]{}DPpOo3|/\\*<>@$])/g, replacement: "$1" },
  { pattern: /([([{])\s+/g, replacement: "$1" },
  { pattern: /\s+([)\]}])/g, replacement: "$1" },
];

export function preserveCase(match: string, replacement: string): string {
  if (!replacement) return replacement;
  const letters = match.match(/[A-Za-zÀ-ÿ]/g);
  if (letters?.length && letters.every((letter) => letter === letter.toUpperCase())) return replacement.toUpperCase();
  if (match[0] === match[0]?.toUpperCase()) return replacement[0].toUpperCase() + replacement.slice(1);
  return replacement;
}

export function applyRules(text: string, list: Rule[]): string {
  let result = text;
  for (const { pattern, replacement } of list) {
    result = result.replace(pattern, (match: string, ...rest: unknown[]) => {
      // A replacer's return value is used literally, so `$1` to `$9` are expanded here. The
      // groups are the leading arguments, before the offset (a number).
      const groups: unknown[] = [];
      for (const value of rest) {
        if (typeof value === "number") break;
        groups.push(value);
      }
      const expanded = replacement.replace(/\$(\d)/g, (_: string, index: string) => {
        const group = groups[Number(index) - 1];
        return typeof group === "string" ? group : "";
      });
      return preserveCase(match, expanded);
    });
  }
  return result;
}

let customSource: string | null = null;
let customRules: Rule[] = [];

/// `word=replacement` per line, cached until the text changes.
export function customRulesFrom(source: string): Rule[] {
  const text = source.trim();
  if (text === customSource) return customRules;
  customSource = text;
  customRules = [];
  for (const line of text.split(/\r?\n/)) {
    const at = line.indexOf("=");
    if (at < 1) continue;
    const word = line.slice(0, at).trim();
    const replacement = line.slice(at + 1).trim();
    if (word && replacement) customRules.push(wordRule(word, replacement));
  }
  return customRules;
}

export function protect(text: string): { text: string; values: string[] } {
  const values: string[] = [];
  return {
    text: text.replace(PROTECTED, (match) => {
      values.push(match);
      return `${values.length - 1}`;
    }),
    values,
  };
}

export const restore = (text: string, values: string[]) =>
  text.replace(RESTORE, (match, index: string) => values[Number(index)] ?? match);

const looksItalian = (text: string) =>
  /[àèéìòù]/i.test(text) ||
  /\b(ciao|grazie|prego|perché|perche|come|dove|quando|questo|questa|sono|sei|abbiamo|avete|hanno|non|che|gli|della|nella|quindi)\b/i.test(text);

function isAllCaps(text: string): boolean {
  const letters = text.match(/[A-Za-zÀ-ÿ]/g);
  return Boolean(letters && letters.length >= 8 && letters.every((letter) => letter === letter.toUpperCase()));
}

const normalizeSpaces = (text: string) =>
  text.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").trim();

function capitalize(text: string, standaloneI: boolean): string {
  const result = text
    .replace(/^(\s*)([a-zàèéìòù])/i, (_, prefix: string, letter: string) => prefix + letter.toUpperCase())
    .replace(/([.!?]\s+)([a-zàèéìòù])/gi, (_, prefix: string, letter: string) => prefix + letter.toUpperCase());
  return standaloneI ? result.replace(/\bi\b/g, "I") : result;
}

// Emoticons ending in a letter, like ":D" or ";-P", would otherwise get a period glued on.
const EMOTICON_END = /(?:^|\s)[:;=8xX][-=^']?[DPpOo3]$/;

const addPeriod = (text: string) =>
  text
    .split("\n")
    .map((line) => {
      const trimmed = line.trimEnd();
      if (!trimmed || !/[A-Za-zÀ-ÿ0-9]$/.test(trimmed) || EMOTICON_END.test(trimmed)) return line;
      return `${trimmed}.`;
    })
    .join("\n");

export const shouldProcess = (content: string) => Boolean(content.trim()) && !content.trimStart().startsWith("/");

export function correct(content: string, options: Options, custom: Rule[]): string {
  if (!shouldProcess(content)) return content;
  const { text: masked, values } = protect(content);
  const italian = options.enableItalian && looksItalian(masked);
  let text = masked;

  if (isAllCaps(text)) text = text.charAt(0).toUpperCase() + text.slice(1).toLowerCase();
  if (options.fixSpaces) text = normalizeSpaces(text);
  if (options.fixPunctuation) text = applyRules(text, PUNCTUATION_RULES);
  if (options.enableItalian && options.fixItalianAccents) text = applyRules(text, ITALIAN_RULES);
  if (options.enableEnglish && !italian) {
    if (options.fixContractions) text = applyRules(text, CONTRACTION_RULES);
    if (options.fixSpelling) text = applyRules(text, SPELLING_RULES);
    if (options.expandSlang) text = applyRules(text, SLANG_RULES);
  }
  text = applyRules(text, custom);
  if (options.fixCapitalization) text = capitalize(text, !italian);
  if (options.addPeriod) text = addPeriod(text);

  return restore(text, values);
}

function distance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = a[i - 1] === b[j - 1] ? previous[j - 1] : Math.min(previous[j - 1], previous[j], current[j - 1]) + 1;
    }
    previous = current;
  }
  return previous[b.length];
}

export const vocabularyOf = (content: string) => [...new Set(content.toLowerCase().match(WORD) ?? [])];

/// Swaps words one typo away from a word of the replied message, leaving protected spans alone.
export function correctFromContext(content: string, vocabulary: string[]): string {
  if (!vocabulary.length || !shouldProcess(content)) return content;
  const { text, values } = protect(content);
  const fixed = text.replace(WORD, (word) => {
    const lower = word.toLowerCase();
    for (const candidate of vocabulary) {
      if (candidate === lower || candidate[0] !== lower[0]) continue;
      if (distance(lower, candidate) === 1) return preserveCase(word, candidate);
    }
    return word;
  });
  return restore(fixed, values);
}
