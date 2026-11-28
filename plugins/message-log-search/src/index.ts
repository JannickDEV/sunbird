// Port of IllegalMessageLogger from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
import { matcher, prune, type Rec, type Status, stronger } from "./search";

// The bundled message-logger already keeps deleted messages and edits inline. This adds what it
// lacks: ghost-ping capture and a searchable archive page. Plugins load in name order, so these
// delete hooks run before message-logger's, which drops the events it keeps.
const { gateway } = phoenix;

const settings = phoenix.settings.define({
  saveDeletes: { type: "switch", title: "Save deleted messages", default: true },
  saveEdits: { type: "switch", title: "Save edited messages", description: "With their earlier versions", default: true },
  saveGhostPings: {
    type: "switch",
    title: "Save ghost pings",
    description: "Deleted messages that mentioned you, even with deleted messages off",
    default: true,
  },
  notifyGhostPings: { type: "switch", title: "Notify on ghost pings", default: true },
  ignoreBots: { type: "switch", title: "Ignore bots", default: false },
  maxEditHistory: {
    type: "number",
    title: "Earlier versions kept per message",
    description: "0 keeps them all",
    default: 50,
  },
  messageLimit: {
    type: "number",
    title: "Maximum saved logs",
    description: "Oldest unprotected logs go first, protected ones always stay. At most 5000",
    default: 2000,
  },
  retentionDays: {
    type: "number",
    title: "Days to keep logs",
    description: "0 keeps them until the limit pushes them out",
    default: 0,
  },
  pageSize: { type: "number", title: "Logs per page", description: "Between 5 and 100", default: 25 },
  showHeaderButton: {
    type: "switch",
    title: "Header button",
    description: "Opens the log from the chat header",
    default: true,
    onChange: (on) => headerButton(on),
  },
  open: { type: "button", title: "Open the log", onPress: () => open("") },
  clearUnprotected: { type: "button", title: "Clear unprotected logs", onPress: () => clear(false) },
  clearAll: { type: "button", title: "Clear every log", onPress: () => clear(true) },
});

interface Snap extends Omit<Rec, "status" | "updated"> {
  mentions: string[];
  everyone: boolean;
}

const EPHEMERAL = 64;
const RECENT_LIMIT = 2000;
const HARD_LIMIT = 5000;
// Storage rewrites the plugin's whole file on every set.
const SAVED_CHARS = 3_000_000;
const FLUSH_MS = 1500;
const KEY = "logs:";

const recent = new Map<string, Snap>();
const archive = new Map<string, Rec>();
let account: string | undefined;
let timer: number | undefined;

const num = (value: number, fallback: number) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback);

const snapshot = (m: Phoenix.GatewayMessage | Phoenix.Message, guild?: string): Snap => ({
  id: m.id,
  channel: m.channel_id,
  guild: ("guild_id" in m ? m.guild_id : undefined) ?? guild,
  author: m.author?.id ?? "",
  name: m.author?.global_name || m.author?.username || "Unknown user",
  username: m.author?.username ?? "",
  bot: m.author?.bot || undefined,
  content: m.content ?? "",
  sent: Date.parse(m.timestamp) || Date.now(),
  attachments: (m.attachments ?? []).map((a) => ({ name: a.filename, url: a.url })),
  embeds: m.embeds?.length ?? 0,
  edits: [],
  mentions: (m.mentions ?? []).slice(0, 50).map((u) => u.id),
  everyone: m.mention_everyone === true,
});

const remember = (snap: Snap) => {
  recent.delete(snap.id);
  recent.set(snap.id, snap);
  if (recent.size > RECENT_LIMIT) recent.delete(recent.keys().next().value!);
};

const ignored = (snap: { bot?: boolean }) => settings.ignoreBots && snap.bot === true;

const schedule = () => {
  if (timer === undefined) timer = setTimeout(flush, FLUSH_MS);
};

function flush() {
  timer = undefined;
  if (!account) return;
  const limit = Math.min(num(settings.messageLimit, 2000) || HARD_LIMIT, HARD_LIMIT);
  let rows = prune([...archive.values()], limit, num(settings.retentionDays, 0), Date.now());
  while (rows.some((rec) => !rec.protected) && JSON.stringify(rows).length > SAVED_CHARS) {
    const drop = Math.max(1, Math.ceil(rows.length / 8));
    let left = drop;
    rows = rows.filter((rec) => rec.protected || left-- <= 0);
  }
  archive.clear();
  for (const rec of rows) archive.set(rec.id, rec);
  try {
    if (rows.length) phoenix.storage.set(KEY + account, rows);
    else phoenix.storage.delete(KEY + account);
  } catch (err) {
    phoenix.log.warn(`saving logs: ${err}`);
  }
}

const isRec = (row: unknown): row is Rec => {
  const rec = row as Rec;
  return (
    !!rec && typeof rec.id === "string" && typeof rec.channel === "string" && typeof rec.content === "string" &&
    Array.isArray(rec.edits) && Array.isArray(rec.attachments) && ["deleted", "edited", "ghost"].includes(rec.status)
  );
};

// Desktop switches accounts without reloading plugins.
const bind = (id: string | null | undefined) => {
  if (!id || id === account) return;
  if (account !== undefined && timer !== undefined) {
    clearTimeout(timer);
    flush();
  }
  account = id;
  archive.clear();
  recent.clear();
  const rows = phoenix.storage.get<unknown[]>(KEY + id);
  if (Array.isArray(rows)) for (const row of rows) if (isRec(row)) archive.set(row.id, row);
};

phoenix.discord.me().then((me) => bind(me?.id)).catch(() => {});
if (gateway.ready) phoenix.on(gateway.ready, (ready) => bind(ready.user?.id));

const record = (snap: Snap, status: Status) => {
  const old = archive.get(snap.id);
  const { mentions: _, everyone: __, ...rest } = snap;
  const edits = old && old.edits.length > snap.edits.length ? old.edits : snap.edits;
  archive.delete(snap.id);
  archive.set(snap.id, {
    ...rest,
    edits,
    status: old ? stronger(old.status, status) : status,
    protected: old?.protected,
    updated: Date.now(),
  });
  schedule();
};

const fromArchive = (id: string): Snap | undefined => {
  const rec = archive.get(id);
  if (!rec) return;
  const { status: _, updated: __, protected: ___, ...rest } = rec;
  return { ...rest, mentions: [], everyone: false };
};

phoenix.on(gateway.messageCreate, (m) => {
  if (!m?.id || typeof m.content !== "string" || (m.flags & EPHEMERAL) !== 0) return;
  // Desktop's message-logger puts kept deleted messages back with a create.
  if (archive.get(m.id)?.deletedAt !== undefined) return;
  remember(snapshot(m));
});

phoenix.on(gateway.messageUpdate, (m) => {
  // Embed-only updates carry no content.
  if (!m?.id || typeof m.content !== "string") return;
  const prev = recent.get(m.id) ?? fromArchive(m.id);
  if (!prev) {
    if ((m.flags & EPHEMERAL) === 0 && m.author) remember(snapshot(m));
    return;
  }
  if (prev.content === m.content) return;
  const at = m.edited_timestamp ? Date.parse(m.edited_timestamp) || Date.now() : Date.now();
  const cap = num(settings.maxEditHistory, 50);
  const edits = [...prev.edits, { content: prev.content, at }];
  const next: Snap = {
    ...prev,
    content: m.content,
    attachments: m.attachments ? m.attachments.map((a) => ({ name: a.filename, url: a.url })) : prev.attachments,
    embeds: m.embeds?.length ?? prev.embeds,
    edits: cap > 0 ? edits.slice(-cap) : edits,
  };
  remember(next);
  if (settings.saveEdits && !ignored(next)) record(next, "edited");
});

const mentionsMe = (snap: Snap) => snap.everyone || (!!account && snap.mentions.includes(account));

const deleted = (snap: Snap) => {
  if (archive.get(snap.id)?.deletedAt !== undefined || ignored(snap)) return;
  const ghost = mentionsMe(snap) && settings.saveGhostPings;
  if (!ghost && !settings.saveDeletes) return;
  snap.deletedAt = Date.now();
  record(snap, ghost ? "ghost" : "deleted");
  if (ghost && settings.notifyGhostPings) {
    phoenix.ui.notify({
      title: "Ghost ping",
      body: `${snap.name} mentioned you and deleted it`,
      onPress: () => open(`id:${snap.id}`),
    });
  }
};

const pad = (id: string) => id.padStart(20, "0");

// Messages from before startup are only in Phoenix's cache. Its row may already be gone when
// the delete went through, unless message-logger kept the message.
const fromCache = async (id: string, guild?: string) => {
  const rows = await phoenix.stores.sql<{ v: string }>(
    "SELECT CAST(v AS TEXT) AS v FROM messages WHERE k LIKE ? LIMIT 1",
    `%:${pad(id)}`,
  );
  if (!rows[0]) return;
  const m = JSON.parse(rows[0].v) as Phoenix.Message;
  if (!m?.author || typeof m.content !== "string" || (m.flags & EPHEMERAL) !== 0) return;
  deleted(snapshot({ ...m, id }, guild));
};

const onDelete = (id: string, channel: string, guild?: string) => {
  if (!settings.saveDeletes && !settings.saveGhostPings) return;
  const snap = recent.get(id) ?? fromArchive(id);
  recent.delete(id);
  if (snap) {
    snap.guild ??= guild;
    deleted(snap);
    return;
  }
  fromCache(id, guild).catch((err) => phoenix.log.debug(`cached message ${id} in ${channel}: ${err}`));
};

phoenix.hook(gateway.messageDelete, { before: (p) => void (p?.id && onDelete(p.id, p.channel_id, p.guild_id)) });
phoenix.hook(gateway.messageDeleteBulk, {
  before: (p) => void p?.ids?.forEach((id) => onDelete(id, p.channel_id, p.guild_id)),
});

/* Names for search and display, read from Phoenix's cache when the page opens. */

const channelNames = new Map<string, string>();
const guildNames = new Map<string, string>();

const pick = (v: unknown, path: string): unknown =>
  path.split(".").reduce<unknown>((o, key) => (o && typeof o === "object" ? (o as Record<string, unknown>)[key] : undefined), v);

/// `paths` of each row whose key ends in one of `ids`, falling back to parsing rows where SQLite has
/// no `json_extract`.
async function lookup(table: string, ids: string[], paths: string[]): Promise<Map<string, unknown[]>> {
  const out = new Map<string, unknown[]>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const marks = chunk.map(() => "?").join(",");
    const where = `WHERE substr(k, -20) IN (${marks})`;
    const args = chunk.map(pad);
    try {
      const cols = paths.map((p, n) => `json_extract(CAST(v AS TEXT), '$.${p}') AS c${n}`).join(", ");
      const rows = await phoenix.stores.sql<Record<string, unknown>>(`SELECT k, ${cols} FROM ${table} ${where}`, ...args);
      for (const row of rows) out.set(String(row.k).slice(-20).replace(/^0+/, ""), paths.map((_, n) => row[`c${n}`]));
    } catch {
      const rows = await phoenix.stores
        .sql<{ k: string; v: string }>(`SELECT k, CAST(v AS TEXT) AS v FROM ${table} ${where}`, ...args)
        .catch(() => []);
      for (const row of rows) {
        try {
          const v = JSON.parse(row.v);
          out.set(row.k.slice(-20).replace(/^0+/, ""), paths.map((p) => pick(v, p)));
        } catch {}
      }
    }
  }
  return out;
}

const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const idList = (v: unknown): string[] => {
  try {
    const list = typeof v === "string" ? JSON.parse(v) : v;
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
};

async function loadNames() {
  const channels = [...new Set([...archive.values()].map((rec) => rec.channel))].filter((id) => !channelNames.has(id));
  const guilds = [...new Set([...archive.values()].map((rec) => rec.guild ?? ""))].filter(
    (id) => id && !guildNames.has(id),
  );
  if (guilds.length) {
    const found = await lookup("guilds", guilds, ["properties.name", "name"]);
    for (const [id, [a, b]] of found) guildNames.set(id, text(a) ?? text(b) ?? `server ${id}`);
  }
  if (!channels.length) return;
  const found = await lookup("channels", channels, ["name", "recipient_ids"]);
  const missing = channels.filter((id) => !found.has(id));
  // Android keeps some server channels only in `channel_stubs`.
  if (missing.length) for (const [id, row] of await lookup("channel_stubs", missing, ["name", "recipient_ids"])) found.set(id, row);
  const people = new Set<string>();
  for (const [, [, r]] of found) idList(r).slice(0, 3).forEach((id) => people.add(id));
  const users = people.size ? await lookup("users", [...people], ["global_name", "username"]) : new Map();
  for (const [id, [name, r]] of found) {
    if (text(name)) {
      channelNames.set(id, `#${name}`);
      continue;
    }
    const who = idList(r).slice(0, 3).map((u) => {
      const [g, n] = users.get(u) ?? [];
      return text(g) ?? text(n) ?? u;
    });
    channelNames.set(id, who.length ? `DM with ${who.join(", ")}` : "Direct message");
  }
}

const names = {
  channel: (id: string) => channelNames.get(id) ?? `channel ${id}`,
  guild: (id: string) => guildNames.get(id) ?? `server ${id}`,
};

/* The log page. */

const LABEL: Record<Status, string> = { deleted: "Deleted", edited: "Edited", ghost: "Ghost ping" };
const date = (at: number) => {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

let page: Phoenix.PageHandle | undefined;
let view = { query: "", index: 0 };

const body = (rec: Rec) => {
  const lines = [rec.content || "(no text)"];
  for (const edit of [...rec.edits].reverse()) lines.push(`Before ${date(edit.at)}: ${edit.content || "(empty)"}`);
  if (rec.attachments.length) lines.push(`Attachments: ${rec.attachments.map((a) => `${a.name} ${a.url}`).join("\n")}`);
  if (rec.embeds) lines.push(`${rec.embeds} embed${rec.embeds === 1 ? "" : "s"}`);
  const when = [`Sent ${date(rec.sent)}`];
  if (rec.deletedAt) when.push(`deleted ${date(rec.deletedAt)}`);
  lines.push(when.join(", "));
  return lines.join("\n");
};

const entry = (rec: Rec): Phoenix.PageSection[] => {
  const where = [names.channel(rec.channel), rec.guild ? names.guild(rec.guild) : ""].filter(Boolean).join(" · ");
  const buttons: Phoenix.PageButton[] = [
    {
      label: "Copy",
      icon: "message.actions.copy_text",
      onPress: () => {
        phoenix.ui.copy(rec.content);
        phoenix.ui.toast("Copied the message");
      },
    },
    {
      label: rec.protected ? "Unprotect" : "Protect",
      onPress: () => {
        rec.protected = rec.protected ? undefined : true;
        schedule();
        show();
      },
    },
    { label: "Copy raw", onPress: () => phoenix.ui.copy(JSON.stringify(rec, null, 2)) },
  ];
  const openUrl = phoenix.ui.openUrl;
  if (openUrl) {
    buttons.push({
      label: "Jump",
      onPress: () => openUrl(`discord://-/channels/${rec.guild ?? "@me"}/${rec.channel}/${rec.id}`),
    });
  }
  if (!rec.protected) {
    buttons.push({
      label: "Delete log",
      danger: true,
      onPress: () => {
        archive.delete(rec.id);
        schedule();
        show();
      },
    });
  }
  return [
    { type: "text", title: `${LABEL[rec.status]}${rec.protected ? " (protected)" : ""} · ${rec.name} · ${where}`, text: body(rec) },
    { type: "buttons", buttons },
  ];
};

function show() {
  const all = [...archive.values()];
  const hits = all.filter(matcher(view.query, names)).sort((a, b) => b.updated - a.updated);
  const size = Math.min(100, Math.max(5, num(settings.pageSize, 25)));
  const pages = Math.max(1, Math.ceil(hits.length / size));
  view.index = Math.min(view.index, pages - 1);
  const shown = hits.slice(view.index * size, (view.index + 1) * size);
  const count = (s: Status) => all.filter((rec) => rec.status === s).length;
  const nav: Phoenix.PageButton[] = [];
  if (view.index > 0) nav.push({ label: "Previous page", onPress: () => ((view.index -= 1), show()) });
  if (view.index < pages - 1) nav.push({ label: "Next page", onPress: () => ((view.index += 1), show()) });
  if (view.query) nav.push({ label: "Show all", onPress: () => open("") });
  if (hits.length) {
    nav.push({
      label: "Copy results as JSON",
      icon: "res://ic_mana_angle_brackets",
      onPress: () => {
        phoenix.ui.copy(JSON.stringify({ format: "IllegalMessageLogger", version: 1, messages: hits }));
        phoenix.ui.toast(`Copied ${hits.length} logs`);
      },
    });
  }
  const sections: Phoenix.PageSection[] = [
    {
      type: "text",
      title: view.query ? `Search: ${view.query}` : "All logs",
      text:
        `${hits.length} of ${all.length} logs, page ${view.index + 1} of ${pages}. ` +
        `${count("deleted")} deleted, ${count("edited")} edited, ${count("ghost")} ghost pings, ` +
        `${all.filter((rec) => rec.protected).length} protected.`,
    },
  ];
  if (nav.length) sections.push({ type: "buttons", buttons: nav });
  for (const rec of shown) sections.push(...entry(rec));
  if (!shown.length) {
    sections.push({
      type: "text",
      title: "Searching",
      text:
        "Send /message-log with a query. from:, channel:, guild:, id:, before:2026-09-01, after:, has:attachment, " +
        "has:embed, has:link, has:edit, is:deleted, is:edited, is:ghost, is:protected. Quote phrases, and put - " +
        'before a term to exclude it, like -"not this".',
    });
  }
  page?.close();
  page = phoenix.ui.openPage({ title: "Message log", sections });
}

function open(query: string) {
  view = { query, index: 0 };
  loadNames()
    .catch((err) => phoenix.log.debug(`reading names: ${err}`))
    .finally(show);
}

async function clear(all: boolean) {
  const picked = await phoenix.ui.choose({
    title: all ? "Clear every log?" : "Clear unprotected logs?",
    message: all ? "Protected logs go too. This cannot be undone." : "Protected logs stay.",
    options: [{ label: "Clear", danger: true }, "Cancel"],
  });
  if (picked !== 0) return;
  for (const [id, rec] of [...archive]) if (all || !rec.protected) archive.delete(id);
  if (timer !== undefined) clearTimeout(timer);
  flush();
  phoenix.ui.toast("Cleared the logs");
}

/* Entry points. */

phoenix.commands.register({
  name: "message-log",
  description: "Search deleted and edited messages and ghost pings",
  icon: "res://ic_mana_transcript",
  execute(args, ctx) {
    bind(ctx.currentUserId);
    open(args.trim());
  },
});

phoenix.ui.addMessageAction({
  label: "Search message log",
  icon: "res://ic_mana_transcript",
  onPress: (ctx) => open(ctx.message?.author ? `from:${ctx.message.author.id}` : `channel:${ctx.channelId}`),
  children: [
    { label: "From this author", onPress: (ctx) => ctx.message?.author && open(`from:${ctx.message.author.id}`) },
    { label: "In this channel", onPress: (ctx) => ctx.channelId && open(`channel:${ctx.channelId}`) },
  ],
});

let header: Phoenix.ButtonRemover | undefined;
function headerButton(on: boolean) {
  if (on && !header) {
    header = phoenix.ui.addHeaderButton({
      icon: "res://ic_mana_transcript",
      label: "Message log",
      onPress: (ctx) => {
        bind(ctx.currentUserId);
        open("");
      },
    });
  } else if (!on && header) {
    header();
    header = undefined;
  }
}
headerButton(settings.showHeaderButton);

phoenix.onUnload(() => {
  if (timer !== undefined) {
    clearTimeout(timer);
    flush();
  }
  page?.close();
});
