/// Pronouns and when they were read. A key is a user id, or `user:guild` for a server profile.
export type Entry = [pronouns: string, at: number];
export type Cache = Record<string, Entry>;

export const TTL_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 3000;
const KEEP_ENTRIES = 2500;

const clean = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s*\n+\s*/g, " ").trim().slice(0, 40) : "";

export const profileTarget = (user: string, guild?: string) =>
  `/users/${user}/profile?with_mutual_guilds=false&with_mutual_friends=false&with_mutual_friends_count=false${
    guild ? `&guild_id=${guild}` : ""
  }`;

/// The entries a profile response holds, or nothing when it isn't one.
export function parseProfile(path: string, body: unknown, now: number): [string, Entry][] | undefined {
  const match = /^\/users\/(\d+|@me)\/profile(?:\?|$)/.exec(path);
  if (!match || typeof body !== "object" || body === null) return;
  const profile = body as {
    user?: { id?: unknown };
    user_profile?: { pronouns?: unknown };
    guild_member_profile?: { pronouns?: unknown; guild_id?: unknown } | null;
  };
  const user = typeof profile.user?.id === "string" ? profile.user.id : match[1];
  if (!/^\d+$/.test(user)) return;
  const out: [string, Entry][] = [[user, [clean(profile.user_profile?.pronouns), now]]];
  const guild = /[?&]guild_id=(\d+)/.exec(path)?.[1];
  if (guild) out.push([`${user}:${guild}`, [clean(profile.guild_member_profile?.pronouns), now]]);
  return out;
}

/// The pronouns to show and whether the profile behind them should be read again.
export function lookup(cache: Cache, user: string, guild: string | undefined, now: number) {
  const key = guild ? `${user}:${guild}` : user;
  const own = cache[key];
  // A server profile without pronouns falls back to the global ones, as Discord does.
  const pronouns = (guild ? cache[key]?.[0] : "") || cache[user]?.[0] || "";
  return { key, pronouns, stale: !own || now - own[1] > TTL_MS };
}

export const shown = (pronouns: string, format: string) =>
  format === "LOWERCASE" ? pronouns.toLowerCase() : pronouns;

/// Keeps the newest entries once there are too many.
export function prune(cache: Cache) {
  const keys = Object.keys(cache);
  if (keys.length <= MAX_ENTRIES) return;
  keys.sort((a, b) => cache[a][1] - cache[b][1]);
  for (const key of keys.slice(0, keys.length - KEEP_ENTRIES)) delete cache[key];
}
