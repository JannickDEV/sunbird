export interface PolishOptions {
  blockedWords: string[];
  fixApostrophes: boolean;
  expandContractions: boolean;
  fixCapitalization: boolean;
  /// Whether periods are added this time; the caller rolls the frequency.
  fixPunctuation: boolean;
}

const CONTRACTIONS: Record<string, string> = {
  "wasn't": "was not",
  "can't": "cannot",
  "don't": "do not",
  "won't": "will not",
  "isn't": "is not",
  "aren't": "are not",
  "haven't": "have not",
  "hasn't": "has not",
  "hadn't": "had not",
  "doesn't": "does not",
  "didn't": "did not",
  "shouldn't": "should not",
  "wouldn't": "would not",
  "couldn't": "could not",
  "that's": "that is",
  "what's": "what is",
  "there's": "there is",
  "how's": "how is",
  "where's": "where is",
  "when's": "when is",
  "who's": "who is",
  "why's": "why is",
  "you'll": "you will",
  "i'll": "I will",
  "they'll": "they will",
  "it'll": "it will",
  "i'm": "I am",
  "you're": "you are",
  "they're": "they are",
  "he's": "he is",
  "she's": "she is",
  "i've": "I have",
  "you've": "you have",
  "we've": "we have",
  "they've": "they have",
  "you'd": "you would",
  "he'd": "he would",
  "she'd": "she would",
  "it'd": "it would",
  "we'd": "we would",
  "they'd": "they would",
  "y'all": "you all",
  "here's": "here is",
};

const MISSING_APOSTROPHE: Record<string, string> = Object.fromEntries(
  Object.keys(CONTRACTIONS).map((contraction) => [contraction.replace(/'/g, ""), contraction]),
);

const wordsRegex = (words: string[]) => new RegExp(`\\b(${words.join("|")})\\b`, "gi");
const MISSING_REGEX = wordsRegex(Object.keys(MISSING_APOSTROPHE));
const CONTRACTION_REGEX = wordsRegex(Object.keys(CONTRACTIONS));

const capData = (text: string) => [...text].filter((char) => /[a-zA-Z]/.test(char)).map((char) => char === char.toUpperCase());

/// Applies the letter case of the typed word to its replacement, repeating the last letter's case
/// when the replacement is longer.
const restoreCap = (text: string, data: boolean[]) => {
  let out = "";
  let index = 0;
  for (const char of text) {
    if (!/[a-zA-Z]/.test(char)) {
      out += char;
      continue;
    }
    out += data[index] ? char.toUpperCase() : char.toLowerCase();
    if (index < data.length - 1) index++;
  }
  return out;
};

const ensureApostrophes = (text: string) =>
  text.replace(MISSING_REGEX, (match) => {
    const fixed = MISSING_APOSTROPHE[match.toLowerCase()];
    return fixed ? restoreCap(fixed, capData(match)) : match;
  });

const expandContractions = (text: string) =>
  text.replace(CONTRACTION_REGEX, (match) => {
    const expanded = CONTRACTIONS[match.toLowerCase()];
    return expanded ? restoreCap(expanded, capData(match)) : match;
  });

// Splits after . ? or ! plus whitespace, but not after abbreviations like "e.g." or "Mr." or an
// ellipsis, and at every line break. Equicord's `(?<!\.)` also refused every single period.
const SENTENCE_SPLIT = /((?<!\w\.\w.)(?<!\b[A-Z][a-z]\.)(?<![A-Z]\.)(?<!\.\.)(?<=[.?!])\s+|\n+)/;

const capitalize = (text: string, blocked: string[]) => {
  let out = "";
  // With a capture group, split alternates sentence, delimiter, sentence, ...
  text.split(SENTENCE_SPLIT).forEach((part, index) => {
    if (!part) return;
    if (index % 2 === 1 || !part.trim()) {
      out += part;
      return;
    }
    const firstWord = /^\s*([\w'-]+)/.exec(part)?.[1]?.toLowerCase() ?? "";
    if ((firstWord && blocked.includes(firstWord)) || part.startsWith("http")) {
      out += part;
      return;
    }
    out += part.replace(/^(\s*)(\S)/, (_, space: string, first: string) => space + first.toUpperCase());
  });
  return out.replace(/\bi\b(?!\s+is\b)(?=['\s]|$)/g, "I");
};

const LINE_ENDS_IN_LINK = /https?:\/\/\S+$|www\.\S+$/;

const addPeriods = (text: string) => {
  const lines = text.split("\n");
  return lines
    .map((line, index) => {
      const stripped = line.trimEnd();
      if (!stripped) return index < lines.length - 1 ? "" : null;
      return /[A-Za-z0-9]$/.test(stripped) && !LINE_ENDS_IN_LINK.test(stripped) ? `${stripped}.` : stripped;
    })
    .filter((line): line is string => line !== null)
    .join("\n");
};

// Code, links, mentions and custom emoji are set aside so no rule rewrites them.
const PROTECTED = /```[\s\S]*?```|`[^`]*`|https?:\/\/\S+|<[@#:a][^>\s]*>/g;
const PLACEHOLDER = /(\d+)/g;

export const polish = (input: string, options: PolishOptions) => {
  const kept: string[] = [];
  let text = input.replace(PROTECTED, (match) => {
    kept.push(match);
    return `${kept.length - 1}`;
  });

  // Contractions are expanded from their apostrophe form, so missing apostrophes go in first.
  if (options.fixApostrophes || options.expandContractions) text = ensureApostrophes(text);
  if (options.fixCapitalization) text = capitalize(text, options.blockedWords);
  if (options.fixPunctuation) text = addPeriods(text);
  if (options.expandContractions) text = expandContractions(text);

  return text.replace(PLACEHOLDER, (_, index: string) => kept[Number(index)] ?? "");
};
