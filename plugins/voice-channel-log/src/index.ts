// Port of VoiceChannelLog from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

// Voice events arrive as untyped gateway events, read here in their API shape. Like the original,
// it only logs the voice channel you are in, and keeps the log in memory until Discord closes.
const { gateway } = phoenix;

const settings = phoenix.settings.define({
  logJoinLeave: { type: "switch", title: "Joins, leaves and moves", default: true },
  logSoundboard: { type: "switch", title: "Soundboard sounds", default: true },
  logMuteDeafen: { type: "switch", title: "Server mutes and deafens", default: true },
  logVideo: { type: "switch", title: "Cameras", default: true },
  logStream: { type: "switch", title: "Screenshares", default: true },
  logActivity: { type: "switch", title: "Activities", default: true },
  ignoreBlockedUsers: { type: "switch", title: "Ignore blocked users", default: false },
  showHeaderButton: {
    type: "switch",
    title: "Header button",
    description: "Opens the log of the voice channel you are in",
    default: true,
    onChange: (on) => headerButton(on),
  },
});

type Kind =
  | "join"
  | "leave"
  | "move"
  | "soundboard"
  | "server_mute"
  | "server_deafen"
  | "self_video"
  | "self_stream"
  | "activity"
  | "activity_stop";

interface Entry {
  type: Kind;
  user: string;
  at: number;
  from?: string;
  to?: string;
  enabled?: boolean;
  sound?: string;
  activity?: string;
}

interface Prev {
  channel: string;
  guild?: string;
  mute: boolean;
  deaf: boolean;
  video: boolean;
  stream: boolean;
}

interface RawState {
  user_id?: string;
  channel_id?: string | null;
  guild_id?: string | null;
  mute?: boolean;
  deaf?: boolean;
  self_video?: boolean;
  self_stream?: boolean;
  member?: { user?: Phoenix.User; nick?: string | null };
}

const PER_CHANNEL = 500;
const CHANNELS = 50;
const BLOCKED = 2;

const logs = new Map<string, Entry[]>();
const prev = new Map<string, Prev>();
const userNames = new Map<string, string>();
const blocked = new Set<string>();
const activities = new Map<string, Set<string>>();
let me: string | undefined;
let mine: { channel: string; guild?: string } | undefined;
let callStart: number | undefined;
let joinedAt = 0;

const log = (channel: string, entry: Omit<Entry, "at">) => {
  let list = logs.get(channel);
  if (!list) {
    list = [];
    logs.set(channel, list);
    if (logs.size > CHANNELS) logs.delete(logs.keys().next().value!);
  }
  list.push({ ...entry, at: Date.now() });
  if (list.length > PER_CHANNEL) list.splice(0, list.length - PER_CHANNEL);
};

const isMine = (channel?: string | null) => !!channel && mine?.channel === channel;
const shouldLog = (user: string) => !(settings.ignoreBlockedUsers && blocked.has(user));

const remember = (s: RawState) => {
  const user = s.member?.user;
  if (user?.id) userNames.set(user.id, s.member?.nick || user.global_name || user.username);
};

const toPrev = (s: RawState, guild?: string): Prev => ({
  channel: s.channel_id!,
  guild: s.guild_id ?? guild,
  mute: s.mute === true,
  deaf: s.deaf === true,
  video: s.self_video === true,
  stream: s.self_stream === true,
});

function own(s: RawState) {
  const channel = s.channel_id ?? undefined;
  const old = mine?.channel;
  if (channel === old) return;
  if (old && settings.logJoinLeave) log(old, { type: "leave", user: me! });
  activities.clear();
  if (!channel) {
    mine = undefined;
    callStart = undefined;
    return;
  }
  mine = { channel, guild: s.guild_id ?? undefined };
  callStart = joinedAt = Date.now();
  if (settings.logJoinLeave) log(channel, { type: "join", user: me! });
}

function other(s: RawState) {
  const user = s.user_id!;
  const channel = s.channel_id ?? undefined;
  const before = prev.get(user);
  const old = before?.channel;
  if (channel) prev.set(user, toPrev(s));
  else prev.delete(user);
  if (!shouldLog(user)) return;

  if (old !== channel && settings.logJoinLeave) {
    if (!old && channel) {
      // Discord replays who is already there right after you join.
      if (isMine(channel) && Date.now() - joinedAt >= 5000) log(channel, { type: "join", user });
    } else if (old && !channel) {
      if (isMine(old)) log(old, { type: "leave", user });
    } else if (old && channel) {
      if (isMine(old)) log(old, { type: "move", user, from: old, to: channel });
      if (isMine(channel)) log(channel, { type: "move", user, from: old, to: channel });
    }
  }

  if (!before || !channel || !(isMine(channel) || isMine(old))) return;
  const now = toPrev(s);
  if (settings.logMuteDeafen) {
    if (now.mute !== before.mute) log(channel, { type: "server_mute", user, enabled: now.mute });
    if (now.deaf !== before.deaf) log(channel, { type: "server_deafen", user, enabled: now.deaf });
  }
  if (settings.logVideo && now.video !== before.video) log(channel, { type: "self_video", user, enabled: now.video });
  if (settings.logStream && now.stream !== before.stream) log(channel, { type: "self_stream", user, enabled: now.stream });
}

const onState = (raw: unknown) => {
  const s = raw as RawState | null;
  if (!s?.user_id) return;
  remember(s);
  if (me && s.user_id === me) own(s);
  else other(s);
};

const prime = (states: unknown, guild?: string) => {
  if (!Array.isArray(states)) return;
  for (const s of states as RawState[]) {
    if (!s?.user_id || !s.channel_id) continue;
    remember(s);
    if (s.user_id === me) mine ??= { channel: s.channel_id, guild: s.guild_id ?? guild };
    else prev.set(s.user_id, toPrev(s, guild));
  }
};

const sig = (name: string) => gateway[name];
const listen = (name: string, fn: (payload: any) => void) => {
  const s = sig(name);
  if (s) phoenix.on(s, fn);
};

listen("voiceStateUpdate", onState);
listen("guildCreate", (g) => prime(g?.voice_states, g?.id));
// READY skips the event registry on mobile, so this only fires on Desktop.
if (gateway.ready) {
  phoenix.on(gateway.ready, (ready) => {
    me ??= ready.user?.id;
    const guilds = (ready as unknown as { guilds?: { id: string; voice_states?: unknown }[] }).guilds ?? [];
    for (const g of guilds) prime(g.voice_states, g.id);
  });
}

listen("voiceChannelEffectSend", (e) => {
  if (!settings.logSoundboard || !e?.sound_id || !e.user_id || !isMine(e.channel_id) || !shouldLog(e.user_id)) return;
  const emoji = e.emoji?.name ? ` ${e.emoji.id ? `:${e.emoji.name}:` : e.emoji.name}` : "";
  log(e.channel_id, { type: "soundboard", user: e.user_id, sound: `${e.sound_id}${emoji}` });
});

const appNames = new Map<string, string>();
const appName = async (id: string) => {
  if (!appNames.has(id)) {
    const res = await phoenix.discord.get(`/applications/${id}/rpc`).catch(() => undefined);
    const name = res?.ok ? res.json<{ name?: string }>().name : undefined;
    appNames.set(id, name || "Unknown activity");
  }
  return appNames.get(id)!;
};

listen("embeddedActivityUpdateV2", (e) => {
  const channel = e?.location?.channel_id;
  const app = e?.application_id;
  if (!settings.logActivity || !app || !isMine(channel)) return;
  const now = new Set<string>(((e.participants ?? []) as { user_id?: string }[]).map((p) => p.user_id!).filter(Boolean));
  const was = activities.get(app) ?? new Set<string>();
  const joined = [...now].filter((u) => !was.has(u) && shouldLog(u));
  const left = [...was].filter((u) => !now.has(u) && shouldLog(u));
  activities.set(app, now);
  if (!joined.length && !left.length) return;
  appName(app).then((activity) => {
    for (const user of joined) log(channel, { type: "activity", user, activity });
    for (const user of left) log(channel, { type: "activity_stop", user, activity });
  });
});

/* Blocked users, for the setting. */

const readRelationship = (r: Record<string, unknown>) => {
  const id = String(r.id ?? r.user_id ?? (r.user as { id?: unknown } | undefined)?.id ?? "").split(":").pop()!.replace(/^0+/, "");
  if (!id) return;
  if (Number(r.type) === BLOCKED) blocked.add(id);
  else blocked.delete(id);
};
listen("relationshipAdd", (r) => r && readRelationship(r));
listen("relationshipUpdate", (r) => r && readRelationship(r));
listen("relationshipRemove", (r) => r?.id && blocked.delete(String(r.id)));

const pad = (id: string) => id.padStart(20, "0");
const parse = (v: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};

async function start() {
  const self = await phoenix.discord.me();
  me = self?.id ?? me;
  if (self) userNames.set(self.id, self.global_name || self.username);
  const rows = await phoenix.stores.sql<{ k: string; v: string }>("SELECT k, CAST(v AS TEXT) AS v FROM relationships");
  for (const { k, v } of rows) {
    const r = parse(v);
    if (r) readRelationship({ id: k, ...r });
  }
  // Voice states Phoenix cached, for who was already in your channel. Its table name is not
  // fixed across builds, so it is looked up.
  const tables = await phoenix.stores.sql<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%voice_state%'",
  );
  for (const { name } of tables) {
    if (!/^\w+$/.test(name)) continue;
    const states = await phoenix.stores.sql<{ k: string; v: string }>(`SELECT k, CAST(v AS TEXT) AS v FROM ${name}`);
    prime(states.map(({ v }) => parse(v)).filter(Boolean));
  }
  if (mine) {
    callStart = joinedAt = Date.now();
    if (settings.logJoinLeave && me) log(mine.channel, { type: "join", user: me });
  }
}
start().catch((err) => phoenix.log.warn(`starting: ${err}`));

/* The log page. */

const channelNames = new Map<string, string>();

async function names(channel: string, users: string[]) {
  const missing = users.filter((u) => !userNames.has(u));
  for (let i = 0; i < missing.length; i += 200) {
    const chunk = missing.slice(i, i + 200);
    const rows = await phoenix.stores.sql<{ k: string; v: string }>(
      `SELECT k, CAST(v AS TEXT) AS v FROM users WHERE substr(k, -20) IN (${chunk.map(() => "?").join(",")})`,
      ...chunk.map(pad),
    );
    for (const { k, v } of rows) {
      const u = parse(v);
      if (u) userNames.set(k.slice(-20).replace(/^0+/, ""), String(u.global_name || u.username));
    }
  }
  const ids = [channel, ...logs.get(channel)!.flatMap((e) => [e.from, e.to])].filter(
    (id): id is string => !!id && !channelNames.has(id),
  );
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const rows = await phoenix.stores.sql<{ k: string; v: string }>(
    `SELECT k, CAST(v AS TEXT) AS v FROM channels WHERE substr(k, -20) IN (${unique.map(() => "?").join(",")})`,
    ...unique.map(pad),
  );
  for (const { k, v } of rows) {
    const c = parse(v);
    if (c) channelNames.set(k.slice(-20).replace(/^0+/, ""), typeof c.name === "string" && c.name ? c.name : "call");
  }
}

const who = (id: string) => userNames.get(id) ?? `user ${id}`;
const where = (id?: string) => (id ? `#${channelNames.get(id) ?? id}` : "?");
const clock = (at: number) => {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};
const into = (at: number) => {
  if (callStart === undefined || at < callStart) return "";
  const minutes = Math.floor((at - callStart) / 60000);
  const h = Math.floor(minutes / 60);
  return h > 0 ? ` · ${h}h ${minutes % 60}m into the call` : minutes > 0 ? ` · ${minutes}m into the call` : " · start of call";
};

const describe = (e: Entry, channel: string) => {
  const name = who(e.user);
  const onOff = e.enabled ? "on" : "off";
  switch (e.type) {
    case "join":
      return `${name} joined`;
    case "leave":
      return `${name} left`;
    case "move":
      return e.to === channel ? `${name} moved in from ${where(e.from)}` : `${name} moved to ${where(e.to)}`;
    case "soundboard":
      return `${name} played sound ${e.sound}`;
    case "server_mute":
      return `${name} was server ${e.enabled ? "muted" : "unmuted"}`;
    case "server_deafen":
      return `${name} was server ${e.enabled ? "deafened" : "undeafened"}`;
    case "self_video":
      return `${name} turned their camera ${onOff}`;
    case "self_stream":
      return `${name} turned screenshare ${onOff}`;
    case "activity":
      return `${name} started ${e.activity}`;
    case "activity_stop":
      return `${name} left ${e.activity}`;
  }
};

let page: Phoenix.PageHandle | undefined;

function show(channel: string) {
  const list = logs.get(channel) ?? [];
  const text = list.length
    ? list.map((e) => `${clock(e.at)} · ${describe(e, channel)}${channel === mine?.channel ? into(e.at) : ""}`).join("\n")
    : "Nothing logged in this channel yet.";
  const sections: Phoenix.PageSection[] = [
    { type: "text", title: where(channel), text },
    {
      type: "buttons",
      buttons: [
        { label: "Refresh", onPress: () => open(channel) },
        {
          label: "Copy",
          icon: "message.actions.copy_text",
          onPress: () => {
            phoenix.ui.copy(text);
            phoenix.ui.toast("Copied the log");
          },
        },
        {
          label: "Clear",
          danger: true,
          onPress: () => {
            logs.delete(channel);
            show(channel);
          },
        },
      ],
    },
  ];
  page?.close();
  page = phoenix.ui.openPage({ title: "Voice Channel Log", sections });
}

function open(channel = mine?.channel) {
  if (!channel) {
    phoenix.ui.toast("You are not in a voice channel");
    return;
  }
  if (!logs.has(channel)) logs.set(channel, []);
  const users = [...new Set(logs.get(channel)!.map((e) => e.user))];
  names(channel, users)
    .catch((err) => phoenix.log.debug(`reading names: ${err}`))
    .finally(() => show(channel));
}

phoenix.commands.register({
  name: "vclog",
  description: "Shows the log of your voice channel, or of a channel ID",
  icon: "res://ic_mana_headphones",
  execute: (args) => void open(args.trim().match(/\d{17,20}/)?.[0]),
});

let header: Phoenix.ButtonRemover | undefined;
function headerButton(on: boolean) {
  if (on && !header) {
    header = phoenix.ui.addHeaderButton({ icon: "res://ic_mana_headphones", label: "Voice Channel Log", onPress: () => open() });
  } else if (!on && header) {
    header();
    header = undefined;
  }
}
headerButton(settings.showHeaderButton);

phoenix.onUnload(() => page?.close());
