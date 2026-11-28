export type Status = "deleted" | "edited" | "ghost";

export interface Edit {
  content: string;
  at: number;
}

export interface Rec {
  id: string;
  channel: string;
  guild?: string;
  author: string;
  name: string;
  username: string;
  bot?: boolean;
  content: string;
  sent: number;
  attachments: { name: string; url: string }[];
  embeds: number;
  edits: Edit[];
  status: Status;
  deletedAt?: number;
  protected?: boolean;
  updated: number;
}

export interface Names {
  channel(id: string): string;
  guild(id: string): string;
}

interface Term {
  key: string;
  value: string;
  negated: boolean;
  time: number;
}

const KEYS = new Set([
  "from", "user", "channel", "in", "guild", "server", "id", "message", "before", "after", "has", "is", "text", "content",
]);

export function parse(query: string): Term[] {
  return (query.trim().match(/-?(?:[\w-]+:)?(?:"[^"]*"|\S+)/g) ?? [])
    .map((raw) => {
      const negated = raw.startsWith("-");
      const body = negated ? raw.slice(1) : raw;
      const term = body.replace(/^"|"$/g, "");
      const at = term.indexOf(":");
      const key = at === -1 ? "" : term.slice(0, at).toLowerCase();
      const plain = body.startsWith('"') || at === -1 || !KEYS.has(key);
      const value = (plain ? term : term.slice(at + 1).replace(/^"|"$/g, "")).toLowerCase();
      const k = plain ? "text" : key;
      return { key: k, value, negated, time: k === "before" || k === "after" ? Date.parse(value) : NaN };
    })
    .filter((term) => term.value.length > 0);
}

const LINK = /(?:https?:\/\/|www\.)/i;

/// Search syntax from IllegalMessageLogger: `from:`, `channel:`, `guild:`, `id:`, `before:`, `after:`,
/// `has:attachment|embed|link|edit`, `is:deleted|edited|ghost|protected`, quoted phrases and `-` to exclude.
export function matcher(query: string, names: Names): (rec: Rec) => boolean {
  const terms = parse(query);
  if (!terms.length) return () => true;
  return (rec) => {
    const channel = names.channel(rec.channel).toLowerCase();
    const guild = rec.guild ? names.guild(rec.guild).toLowerCase() : "";
    return terms.every((term) => {
      const { value } = term;
      let hit: boolean;
      switch (term.key) {
        case "from":
        case "user":
          hit = rec.author === value || rec.name.toLowerCase().includes(value) || rec.username.toLowerCase().includes(value);
          break;
        case "channel":
        case "in":
          hit = rec.channel === value || channel.includes(value);
          break;
        case "guild":
        case "server":
          hit = rec.guild === value || (!!guild && guild.includes(value));
          break;
        case "id":
        case "message":
          hit = rec.id === value;
          break;
        case "before":
          hit = rec.sent < term.time;
          break;
        case "after":
          hit = rec.sent > term.time;
          break;
        case "has":
          hit =
            (value === "attachment" && rec.attachments.length > 0) ||
            (value === "embed" && rec.embeds > 0) ||
            (value === "edit" && rec.edits.length > 0) ||
            (value === "link" && LINK.test(rec.content));
          break;
        case "is":
          hit =
            (value === "protected" && !!rec.protected) ||
            (value === "deleted" && rec.status === "deleted") ||
            (value === "edited" && rec.status === "edited") ||
            (["ghost", "ghostping", "ghost-ping"].includes(value) && rec.status === "ghost");
          break;
        default:
          hit = [rec.content, rec.name, rec.username, channel, guild, rec.id, rec.author, rec.channel, rec.guild ?? "",
            ...rec.edits.map((edit) => edit.content)]
            .some((text) => text.toLowerCase().includes(value));
      }
      return term.negated ? !hit : hit;
    });
  };
}

const RANK: Record<Status, number> = { edited: 0, deleted: 1, ghost: 2 };

/// A ghost ping stays one when the message is edited or deleted again.
export const stronger = (a: Status, b: Status) => (RANK[a] >= RANK[b] ? a : b);

/// Drops records past `days` and past `limit`, oldest first by last change. Protected ones stay.
export function prune(recs: Rec[], limit: number, days: number, now: number): Rec[] {
  const cutoff = days > 0 ? now - days * 86_400_000 : -Infinity;
  const kept = recs.filter((rec) => rec.protected || rec.updated >= cutoff).sort((a, b) => a.updated - b.updated);
  let excess = kept.length - limit;
  if (excess <= 0) return kept;
  return kept.filter((rec) => rec.protected || excess-- <= 0);
}
