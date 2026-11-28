// Port of UserVoiceShow from Vencord (GPL-3.0-or-later), rewritten for Sunbird.
import { has, load } from "../../permissions-viewer/src/permissions";
import { deaf, locked, muted, speaker } from "./icons";

// Voice states arrive as untyped gateway events. Like the original, a channel you can't see
// shows nothing, so each channel's permissions are worked out from Phoenix's cache first.
const { gateway } = phoenix;
const mobile = phoenix.platform === "android" || phoenix.platform === "ios";

const settings = phoenix.settings.define({
  showInMemberList: {
    type: "switch",
    title: "Show in the member and DM list",
    default: true,
    onChange: (on) => sync("members", on),
  },
  showInMessages: {
    type: "switch",
    title: "Show in messages",
    description: "After the author's name",
    default: true,
    onChange: (on) => sync("messages", on),
  },
  showInUserProfileModal: {
    type: "switch",
    title: "Show on profiles",
    description: "A section naming the channel and who is in it (phones only)",
    default: true,
    onChange: (on) => sync("profile", on),
  },
});

interface State {
  channel: string;
  guild?: string;
  muted: boolean;
  deaf: boolean;
}

interface RawState {
  user_id?: string;
  channel_id?: string | null;
  guild_id?: string | null;
  mute?: boolean;
  deaf?: boolean;
  self_mute?: boolean;
  self_deaf?: boolean;
  member?: { user?: Phoenix.User; nick?: string | null };
}

type Access = "open" | "locked" | "hidden";

const VIEW_CHANNEL = 10;
const CONNECT = 20;
const ACCESS_TTL = 10 * 60_000;

const states = new Map<string, State>();
const userNames = new Map<string, string>();
const access = new Map<string, { value: Access; at: number }>();
const pending = new Map<string, Promise<Access>>();
let me: string | undefined;

const sql: Parameters<typeof load>[0] = (query, ...args) => phoenix.stores.sql(query, ...args);

async function compute(channel: string, self: string): Promise<Access> {
  const found = await load(sql, channel, self);
  if (typeof found === "string") {
    // DMs and group calls have no permissions; anything else unknown stays hidden.
    return found === "Permissions only exist in servers." ? "open" : "hidden";
  }
  const { all, server, channel: here } = found.permissions;
  if (all) return "open";
  const value = (here ?? server).value;
  if (!has(value, VIEW_CHANNEL)) return "hidden";
  return has(value, CONNECT) ? "open" : "locked";
}

/// What the user may see of `channel`, or undefined while it is being worked out.
function accessOf(channel: string): Access | undefined {
  const known = access.get(channel);
  if (known && Date.now() - known.at < ACCESS_TTL) return known.value;
  if (me && !pending.has(channel)) {
    const job = compute(channel, me)
      .catch((err) => {
        phoenix.log.debug(`permissions for ${channel}: ${err}`);
        return "hidden" as Access;
      })
      .then((value) => {
        access.set(channel, { value, at: Date.now() });
        pending.delete(channel);
        // Draw everyone in that channel again now that it is known.
        for (const [id, s] of states) if (s.channel === channel) redraw(id);
        return value;
      });
    pending.set(channel, job);
  }
  return known?.value;
}

const shown = (user: string) => {
  const s = states.get(user);
  if (!s) return;
  const a = accessOf(s.channel);
  return a && a !== "hidden" ? { ...s, access: a } : undefined;
};

const render = ({ userId }: { userId: string }): Phoenix.Rendered => {
  const s = shown(userId);
  if (!s) return null;
  const [icon, text] =
    s.access === "locked" ? [locked, "🔒"] : s.deaf ? [deaf, "🔇"] : s.muted ? [muted, "🎙️"] : [speaker, "🔊"];
  return { text, icons: [{ svg: icon.svg, color: 0xff949ba4, ...(mobile ? { uri: icon.png } : {}) }] };
};

type Place = "members" | "messages" | "profile";
const removers: Partial<Record<Place, Phoenix.Remover>> = {};
const redraw = (user: string) => {
  removers.members?.update?.(user);
  removers.messages?.update?.(user);
  removers.profile?.update?.(user);
};

const pad = (id: string) => id.padStart(20, "0");
const parse = (v: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};

async function profile({ userId }: Phoenix.ProfileContext): Promise<Phoenix.Rendered> {
  if (!userId) return null;
  const s = shown(userId) ?? (states.has(userId) ? await settle(userId) : undefined);
  if (!s) return null;
  const rows = await phoenix.stores.sql<{ v: string }>(
    "SELECT CAST(v AS TEXT) AS v FROM channels WHERE k LIKE ? LIMIT 1",
    `%:${pad(s.channel)}`,
  );
  const name = rows[0] ? parse(rows[0].v)?.name : undefined;
  const others = [...states].filter(([, o]) => o.channel === s.channel).map(([id]) => userNames.get(id) ?? `user ${id}`);
  const list = others.slice(0, 13).join(", ") + (others.length > 13 ? ` and ${others.length - 13} more` : "");
  return `In ${typeof name === "string" && name ? `#${name}` : "a call"}${s.access === "locked" ? " (locked)" : ""}${s.muted ? ", muted" : ""}${s.deaf ? ", deafened" : ""}\n${list}`;
}

const settle = async (user: string) => {
  const s = states.get(user);
  if (!s) return;
  const a = accessOf(s.channel) ?? (await pending.get(s.channel));
  return a && a !== "hidden" ? { ...s, access: a } : undefined;
};

function sync(place: Place, on: boolean) {
  const current = removers[place];
  if (on && !current) {
    if (place === "members") removers.members = phoenix.ui.addMemberDecoration?.({ render });
    else if (place === "messages") removers.messages = phoenix.ui.addMessageHeaderDecoration?.({ render });
    else removers.profile = phoenix.ui.addProfileSection({ title: "In Voice Chat", render: profile });
  } else if (!on && current) {
    current();
    delete removers[place];
  }
}
sync("members", settings.showInMemberList);
sync("messages", settings.showInMessages);
sync("profile", settings.showInUserProfileModal);

/* Voice states. */

const apply = (s: RawState, guild?: string) => {
  const user = s.user_id;
  if (!user) return;
  const member = s.member?.user;
  if (member?.id) userNames.set(member.id, s.member?.nick || member.global_name || member.username);
  const before = states.get(user);
  if (!s.channel_id) {
    if (states.delete(user)) redraw(user);
    return;
  }
  const next: State = {
    channel: s.channel_id,
    guild: s.guild_id ?? guild,
    muted: s.mute === true || s.self_mute === true,
    deaf: s.deaf === true || s.self_deaf === true,
  };
  states.set(user, next);
  if (!before || before.channel !== next.channel || before.muted !== next.muted || before.deaf !== next.deaf) redraw(user);
};

const prime = (list: unknown, guild?: string) => {
  if (Array.isArray(list)) for (const s of list as RawState[]) if (s) apply(s, guild);
};

const listen = (name: string, fn: (payload: any) => void) => {
  const sig = gateway[name];
  if (sig) phoenix.on(sig, fn);
};

listen("voiceStateUpdate", (s) => s && apply(s));
listen("guildCreate", (g) => prime(g?.voice_states, g?.id));
// READY skips the event registry on mobile, so this only fires on Desktop.
if (gateway.ready) {
  phoenix.on(gateway.ready, (ready) => {
    me ??= ready.user?.id;
    const guilds = (ready as unknown as { guilds?: { id: string; voice_states?: unknown }[] }).guilds ?? [];
    for (const g of guilds) prime(g.voice_states, g.id);
  });
}
// Permissions change with roles and overwrites, so they are worked out again.
for (const name of ["channelUpdate", "guildRoleUpdate", "guildRoleDelete", "guildMemberUpdate"]) {
  listen(name, () => access.clear());
}
listen("guildDelete", (g) => {
  for (const [user, s] of states) if (s.guild === g?.id && states.delete(user)) redraw(user);
});

async function start() {
  me = (await phoenix.discord.me())?.id ?? me;
  for (const user of states.keys()) redraw(user);
  // Voice states Phoenix cached. Its table name is not fixed across builds, so it is looked up.
  const tables = await phoenix.stores.sql<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%voice_state%'",
  );
  for (const { name } of tables) {
    if (!/^\w+$/.test(name)) continue;
    const rows = await phoenix.stores.sql<{ v: string }>(`SELECT CAST(v AS TEXT) AS v FROM ${name}`);
    prime(rows.map(({ v }) => parse(v)));
  }
}
start().catch((err) => phoenix.log.warn(`starting: ${err}`));
