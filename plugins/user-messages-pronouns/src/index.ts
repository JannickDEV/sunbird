// Port of UserMessagesPronouns from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

import { type Cache, type Entry, lookup, parseProfile, profileTarget, prune, shown } from "./pronouns";

interface Author {
  user: string;
  guild?: string;
  skip: boolean;
}

const STORE = "pronouns";
// Discord's profile endpoint rate-limits hard, so lookups go one at a time.
const GAP_MS = 2500;
const MAX_QUEUE = 60;
const MAX_WAITING = 2000;
const MAX_AUTHORS = 5000;
const AUTO_MODERATION_ACTION = 24;
const MUTED = 0xff949ba4;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.replace(/^0+/, "");

const settings = phoenix.settings.define({
  pronounsFormat: {
    type: "select",
    title: "Format",
    options: [
      { value: "LOWERCASE", label: "Lowercase" },
      { value: "CAPITALIZED", label: "As written" },
    ],
    default: "LOWERCASE",
    onChange: () => accessory.update?.(),
  },
  showSelf: {
    type: "switch",
    title: "Show my own pronouns",
    default: true,
    onChange: () => accessory.update?.(),
  },
  fetchProfiles: {
    type: "switch",
    title: "Look up missing profiles",
    description:
      "Asks Discord for the profile of authors whose pronouns are not saved yet, one every few seconds. Off, only profiles Discord loads itself (when you open one) are used.",
    default: true,
  },
  forget: {
    type: "button",
    title: "Forget saved pronouns",
    onPress() {
      cache = {};
      phoenix.storage.delete(STORE);
      accessory.update?.();
      phoenix.ui.toast("Forgot every saved pronoun");
    },
  },
});

let cache: Cache = phoenix.storage.get<Cache>(STORE) ?? {};

/* Saving at most every 5 seconds, since storage writes go to disk. */

let saveTimer: number | undefined;
const save = () => {
  if (saveTimer !== undefined) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    prune(cache);
    phoenix.storage.set(STORE, cache);
  }, 5000);
};

const store = (key: string, entry: Entry) => {
  cache[key] = entry;
  save();
};

/* Messages waiting for a profile, redrawn once it arrives. */

const waiting = new Map<string, Set<string>>();
let waitingCount = 0;
const wait = (key: string, messageId: string) => {
  if (waitingCount >= MAX_WAITING) return;
  let set = waiting.get(key);
  if (!set) waiting.set(key, (set = new Set()));
  if (!set.has(messageId)) waitingCount++;
  set.add(messageId);
};
const wake = (key: string) => {
  const set = waiting.get(key);
  if (!set) return;
  waiting.delete(key);
  waitingCount -= set.size;
  for (const id of set) accessory.update?.(id);
};

const learn = (path: string, body: unknown) => {
  const found = parseProfile(path, body, Date.now());
  if (!found) return;
  for (const [key, entry] of found) store(key, entry);
  for (const [key] of found) wake(key);
};

// Profiles Discord loads itself, so opening someone's profile fills the cache for free.
phoenix.discord.onResponse({ pathPrefix: "/users/", pathIncludes: "/profile" }, (res) => {
  if (res.status !== 200) return;
  try {
    learn(res.path, res.json());
  } catch {}
});

/* The lookup queue. */

const queue = new Map<string, { user: string; guild?: string }>();
let busy = false;
let pausedUntil = 0;

const pump = () => {
  if (busy || !queue.size) return;
  busy = true;
  setTimeout(next, Math.max(GAP_MS, pausedUntil - Date.now()));
};

const next = () => {
  const [key, target] = queue.entries().next().value ?? [];
  if (!key || !target || !settings.fetchProfiles) {
    busy = false;
    return;
  }
  queue.delete(key);
  const path = profileTarget(target.user, target.guild);
  phoenix.discord
    .get(path)
    .then((res) => {
      if (res.status === 429) {
        let wait = 30;
        try {
          wait = Number(res.json<{ retry_after?: number }>().retry_after) || wait;
        } catch {}
        pausedUntil = Date.now() + wait * 1000;
        queue.set(key, target);
      } else if (res.ok) {
        learn(path, res.json());
        if (!cache[key]) store(key, ["", Date.now()]);
      } else {
        // Profiles Discord won't show (no shared server, deleted users) are not asked again soon.
        store(key, ["", Date.now()]);
        if (target.guild) store(target.user, cache[target.user] ?? ["", Date.now()]);
        wake(key);
      }
    })
    .catch((e) => phoenix.log.warn("user-messages-pronouns: lookup failed", e))
    .finally(() => {
      busy = false;
      pump();
    });
};

const ask = (user: string, guild: string | undefined, key: string) => {
  if (!settings.fetchProfiles || queue.has(key)) return;
  queue.set(key, { user, guild });
  // The newest messages matter most, so the oldest requests are dropped.
  if (queue.size > MAX_QUEUE) queue.delete(queue.keys().next().value!);
  pump();
};

/* Message authors. */

const authors = new Map<string, Author>();
const channelGuild = new Map<string, string | null>();
let selfId: string | undefined;

sql<{ v: string }>("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'me' LIMIT 1")
  .then((rows) => {
    if (rows[0]) selfId = JSON.parse(rows[0].v)?.id;
  })
  .catch(() => {});

const skipped = (message: Partial<Phoenix.Message>) =>
  !!message.author?.bot || !!message.author?.system || message.type === AUTO_MODERATION_ACTION;

const remember = (id: string, author: Author) => {
  authors.set(id, author);
  if (authors.size > MAX_AUTHORS) authors.delete(authors.keys().next().value!);
};

phoenix.on(phoenix.gateway.messageCreate, (m) => {
  if (!m?.id || !m.author?.id) return;
  if (m.guild_id) channelGuild.set(m.channel_id, m.guild_id);
  remember(m.id, { user: m.author.id, guild: m.guild_id, skip: skipped(m) });
});

const guildOf = async (channel: string) => {
  if (channelGuild.has(channel)) return channelGuild.get(channel) ?? undefined;
  const rows = await sql<{ k: string }>("SELECT k FROM channels WHERE k LIKE ? LIMIT 1", `%:${pad(channel)}`);
  const guild = rows[0] ? unpad(rows[0].k.split(":")[0]) || null : null;
  channelGuild.set(channel, guild);
  if (channelGuild.size > MAX_AUTHORS) channelGuild.delete(channelGuild.keys().next().value!);
  return guild ?? undefined;
};

const authorOf = async (ctx: Phoenix.MessageContext): Promise<Author | undefined> => {
  const known = authors.get(ctx.messageId);
  if (known) return known;
  let message: Partial<Phoenix.GatewayMessage> | undefined = ctx.message;
  let channel = ctx.message?.channel_id ?? ctx.channelId ?? undefined;
  if (!message?.author) {
    // Desktop passes no message, so it comes from the cache (keys are `channel:message`).
    const rows = await sql<{ k: string; v: string }>(
      "SELECT k, CAST(v AS TEXT) AS v FROM messages WHERE k LIKE ? LIMIT 1",
      `%:${pad(ctx.messageId)}`,
    );
    if (!rows[0]) return;
    try {
      message = JSON.parse(rows[0].v);
    } catch {
      return;
    }
    channel = message?.channel_id ?? unpad(rows[0].k.split(":")[0]);
  }
  if (!message?.author?.id || !channel) return;
  const author = { user: message.author.id, guild: message.guild_id ?? (await guildOf(channel)), skip: skipped(message) };
  remember(ctx.messageId, author);
  return author;
};

const accessory = phoenix.ui.addMessageAccessory({
  placement: "header",
  async render(ctx) {
    const author = await authorOf(ctx);
    if (!author || author.skip) return null;
    const self = ctx.currentUserId ?? selfId;
    if (!settings.showSelf && author.user === self) return null;
    const found = lookup(cache, author.user, author.guild, Date.now());
    if (found.stale) {
      wait(found.key, ctx.messageId);
      ask(author.user, author.guild, found.key);
    }
    const text = shown(found.pronouns, settings.pronounsFormat);
    return text ? { text: `• ${text}`, color: MUTED } : null;
  },
});

phoenix.onUnload(() => {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    prune(cache);
    phoenix.storage.set(STORE, cache);
  }
});
