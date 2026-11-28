export const FORMATS = ["R", "t", "T", "d", "s", "S", "D", "f", "F"] as const;
export type Format = (typeof FORMATS)[number];

export const SHORTCUT = /`\d{1,2}:\d{2} ?(?:AM|PM)?`/gi;
const CLOCK = /^(\d{1,2}):(\d{2})(?: ?(AM|PM))?$/i;

/** Hours and minutes of `12:00`, `0:13PM` or `24:00`, or null when it is not a time. */
function clock(text: string): { hours: number; minutes: number } | null {
  const match = CLOCK.exec(text.trim());
  if (!match) return null;
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (minutes > 59) return null;
  const half = match[3]?.toUpperCase();
  if (half) {
    if (hours > 12) return null;
    hours = (hours % 12) + (half === "PM" ? 12 : 0);
  } else if (hours > 24 || (hours === 24 && minutes > 0)) {
    return null;
  }
  return { hours, minutes };
}

/** The next time the clock shows `text`, today or tomorrow, as Unix seconds. */
export function nextClock(text: string, now: Date): number | null {
  const parsed = clock(text);
  if (!parsed) return null;
  const date = new Date(now.getTime());
  // `setHours(24)` rolls over to tomorrow's midnight on its own.
  date.setHours(parsed.hours, parsed.minutes, 0, 0);
  // Adding a calendar day, not 24 hours, keeps the clock time across DST changes.
  if (date.getTime() < now.getTime()) date.setDate(date.getDate() + 1);
  return Math.round(date.getTime() / 1000);
}

/** Rewrites each backticked time in `content` to a `<t:…:t>` timestamp. */
export function replaceShortcuts(content: string, now: Date): string {
  return content.replace(SHORTCUT, (match) => {
    const unix = nextClock(match.slice(1, -1), now);
    return unix === null ? match : `<t:${unix}:t>`;
  });
}

const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
const RELATIVE = /^(?:in\s*|\+)((?:\d+(?:\.\d+)?\s*[smhdw]\s*)+)$/i;
const DATE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?$/;

/**
 * Unix seconds for what someone typed after /timestamp: `now`, a clock time, `2026-12-01`,
 * `2026-12-01 18:30`, `in 2h30m`, `+90m`, or Unix seconds.
 */
export function parseWhen(input: string, now: Date): number | null {
  const text = input.trim();
  if (!text) return null;
  if (/^now$/i.test(text)) return Math.round(now.getTime() / 1000);
  if (/^\d{9,11}$/.test(text)) return Number(text);

  const relative = RELATIVE.exec(text);
  if (relative) {
    let seconds = 0;
    for (const part of relative[1].matchAll(/(\d+(?:\.\d+)?)\s*([smhdw])/gi)) {
      seconds += Number(part[1]) * UNITS[part[2].toLowerCase()];
    }
    return Math.round(now.getTime() / 1000 + seconds);
  }

  const date = DATE.exec(text);
  if (date) {
    const [, y, mo, d, h, mi] = date.map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || (h || 0) > 23 || (mi || 0) > 59) return null;
    const parsed = new Date(y, mo - 1, d, h || 0, mi || 0, 0, 0);
    // `new Date` rolls Feb 31 into March; that is a typo, not a date.
    if (parsed.getMonth() !== mo - 1) return null;
    return Math.round(parsed.getTime() / 1000);
  }

  return nextClock(text, now);
}

/** Splits `/timestamp` arguments into the time and an optional trailing format letter. */
export function parseArgs(args: string, now: Date): { unix: number; format: Format } | null {
  const words = args.trim().split(/\s+/).filter(Boolean);
  let format: Format = "f";
  const last = words[words.length - 1];
  if (last && (FORMATS as readonly string[]).includes(last)) {
    format = last as Format;
    words.pop();
  }
  const unix = parseWhen(words.join(" "), now);
  return unix === null ? null : { unix, format };
}

export const timestamp = (unix: number, format: Format) => `<t:${unix}:${format}>`;
