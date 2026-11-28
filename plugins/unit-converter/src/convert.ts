export type Units = "imperial" | "metric";

interface Rule {
  regex: RegExp;
  convert(groups: string[]): string;
}

const num = (value: string | undefined) => parseFloat(value ?? "0");
const fixed = (value: number) => value.toFixed(2);
const toMeters = (feet: string, inches?: string) => `${fixed(num(feet) / 3.281 + num(inches) / 39.37)}m`;

// Compound units come before their parts, and a span converted once is not matched again.
const imperialToMetric: Rule[] = [
  { regex: /(-?\d+(?:\.\d+)?) ?°?f(?!\w)/gi, convert: (g) => `${fixed((num(g[1]) - 32) * (5 / 9))}°C` },
  { regex: /(\d+) *f(?:ee|oo)?t *(\d+(?:\.\d+)?) *in(?:ch(?:es)?)?(?!\w)/gi, convert: (g) => toMeters(g[1], g[2]) },
  { regex: /(\d+)' ?(\d+(?:\.\d+)?)(?:"|'')?/g, convert: (g) => toMeters(g[1], g[2]) },
  { regex: /(\d+(?:\.\d+)?) *(?:feet|foot|ft)(?!\w)/gi, convert: (g) => toMeters(g[1]) },
  { regex: /(\d+(?:\.\d+)?) *in(?:ch(?:es)?)?(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) * 2.54)}cm` },
  { regex: /(\d+(?:\.\d+)?) ?m(?:p|\/)h(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) * 1.609)}km/h` },
  { regex: /(\d+(?:\.\d+)?) *mi(?:les?)?(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) * 1.609)}km` },
  {
    regex: /(\d+(?:\.\d+)?) *(?:lbs?|pounds?) *(\d+(?:\.\d+)?) *(?:ozs?|ounces?)(?!\w)/gi,
    convert: (g) => `${fixed(num(g[1]) / 2.205 + num(g[2]) / 35.274)}kg`,
  },
  { regex: /(\d+(?:\.\d+)?) *(?:lbs?|pounds?)(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) / 2.205)}kg` },
  { regex: /(\d+(?:\.\d+)?) ?(?:ounces?|ozs?)(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) * 28.35)}g` },
];

const metricToImperial: Rule[] = [
  { regex: /(-?\d+(?:\.\d+)?) ?°?c(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) * (9 / 5) + 32)}°F` },
  {
    regex: /(\d+(?:\.\d+)?) ?(?:km\/h|kmph|kph|kilometers? ?(?:per |\/ ?)h(?:our)?)(?!\w)/gi,
    convert: (g) => `${fixed(num(g[1]) / 1.609)}mph`,
  },
  { regex: /(\d+(?:\.\d+)?) ?(?:km|kms|kilomet(?:er|re)s?)(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) / 1.609)}mi` },
  { regex: /(\d+(?:\.\d+)?) ?(?:cm|centimet(?:er|re)s?)(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) / 2.54)}in` },
  {
    regex: /(\d+(?:\.\d+)?) ?(?:m|met(?:er|re)s?)(?!\w)/gi,
    convert: (g) => {
      const totalInches = Math.round((num(g[1]) * 39.37) * 100) / 100;
      const feet = Math.floor(totalInches / 12);
      const inches = totalInches - feet * 12;
      return inches < 0.005 ? `${feet}ft` : `${feet}ft ${fixed(inches)}in`;
    },
  },
  { regex: /(\d+(?:\.\d+)?) ?(?:kg|kilo(?:gram)?s?)(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) * 2.205)}lb` },
  { regex: /(\d+(?:\.\d+)?) ?(?:g|grams?)(?!\w)/gi, convert: (g) => `${fixed(num(g[1]) / 28.35)}oz` },
];

/// `text` with every unit not in `mine` converted into it, or null when it has none.
export const convertUnits = (text: string, mine: Units): string | null => {
  const rules = mine === "imperial" ? metricToImperial : imperialToMetric;
  const spans: { start: number; end: number; text: string }[] = [];
  for (const rule of rules) {
    for (const match of text.matchAll(rule.regex)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (spans.some((span) => start < span.end && end > span.start)) continue;
      spans.push({ start, end, text: rule.convert([...match]) });
    }
  }
  if (spans.length === 0) return null;
  spans.sort((a, b) => a.start - b.start);
  let out = "";
  let at = 0;
  for (const span of spans) {
    out += text.slice(at, span.start) + span.text;
    at = span.end;
  }
  return out + text.slice(at);
};
