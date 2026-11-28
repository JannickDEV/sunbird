// Port of ShowRolesInChat from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

interface Role {
  id: string;
  name: string;
  position: number;
  color?: number;
  colors?: { primary_color?: number };
}

interface Author {
  user: string;
  bot: boolean;
  guild?: string;
  roles?: string[];
}

const HIDDEN = "hidden";
const MAX_AUTHORS = 5000;
const MAX_MEMBERS = 20_000;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.replace(/^0+/, "");
const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null;

let hidden = new Set<string>(phoenix.storage.get<string[]>(HIDDEN) ?? []);
const saveHidden = () => phoenix.storage.set(HIDDEN, [...hidden]);

const settings = phoenix.settings.define({
  showBots: {
    type: "switch",
    title: "Show on bots",
    description: "Also show the highest role of bots",
    default: false,
    onChange: () => redraw(),
  },
  useRoleColor: {
    type: "switch",
    title: "Use the role's color",
    default: true,
    onChange: () => redraw(),
  },
  showHidden: {
    type: "button",
    title: "Show all hidden roles again",
    onPress() {
      hidden = new Set();
      saveHidden();
      redraw();
      phoenix.ui.toast("Every role shows again");
    },
  },
});

/* What the plugin knows, filled from gateway events and Phoenix's cache. */

const authors = new Map<string, Author>();
const memberRoles = new Map<string, string[]>();
const channelGuild = new Map<string, string | null>();
const guildRoles = new Map<string, Role[]>();

const limit = <K, V>(map: Map<K, V>, max: number) => {
  if (map.size > max) map.delete(map.keys().next().value!);
};

const rememberMember = (guild: string, user: string, roles: unknown) => {
  if (!Array.isArray(roles)) return;
  const key = `${guild}:${user}`;
  memberRoles.delete(key);
  memberRoles.set(key, roles.map(String));
  limit(memberRoles, MAX_MEMBERS);
};

const rememberMessage = (message: Phoenix.GatewayMessage) => {
  if (!message?.id || !message.author?.id) return;
  if (message.guild_id) channelGuild.set(message.channel_id, message.guild_id);
  if (message.guild_id && message.member) rememberMember(message.guild_id, message.author.id, message.member.roles);
  authors.set(message.id, { user: message.author.id, bot: !!message.author.bot, guild: message.guild_id });
  limit(authors, MAX_AUTHORS);
};

phoenix.on(phoenix.gateway.messageCreate, rememberMessage);
phoenix.on(phoenix.gateway.messageUpdate, rememberMessage);

/// The guild of `channel`, from Phoenix's channel keys (`guild:channel`, a zero guild for DMs).
const guildOf = async (channel: string) => {
  if (channelGuild.has(channel)) return channelGuild.get(channel) ?? undefined;
  const rows = await sql<{ k: string }>("SELECT k FROM channels WHERE k LIKE ? LIMIT 1", `%:${pad(channel)}`);
  const guild = rows[0] ? unpad(rows[0].k.split(":")[0]) || null : null;
  channelGuild.set(channel, guild);
  limit(channelGuild, MAX_AUTHORS);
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
  const guild = message.guild_id ?? (await guildOf(channel));
  if (guild && message.member) rememberMember(guild, message.author.id, message.member.roles);
  const author = { user: message.author.id, bot: !!message.author.bot, guild };
  authors.set(ctx.messageId, author);
  limit(authors, MAX_AUTHORS);
  return author;
};

const rolesOfMember = async (guild: string, user: string) => {
  const known = memberRoles.get(`${guild}:${user}`);
  if (known) return known;
  const rows = await sql<{ r: string | null }>(
    "SELECT json_extract(CAST(v AS TEXT), '$.roles') AS r FROM members WHERE k = ? LIMIT 1",
    `${pad(guild)}:${pad(user)}`,
  );
  if (!rows[0]?.r) return;
  try {
    // Ids above 2^53 lose precision as numbers, so they are read from the text.
    const ids = rows[0].r.match(/\d+/g) ?? [];
    rememberMember(guild, user, ids);
    return ids;
  } catch {
    return;
  }
};

/// The guild's roles, highest first.
const rolesOfGuild = async (guild: string) => {
  const known = guildRoles.get(guild);
  if (known) return known;
  const rows = await sql<{ r: string | null }>(
    "SELECT json_extract(CAST(v AS TEXT), '$.roles') AS r FROM guilds WHERE k = ? LIMIT 1",
    pad(guild),
  );
  let list: Role[] = [];
  try {
    const raw: unknown = rows[0]?.r ? JSON.parse(rows[0].r) : [];
    const all = Array.isArray(raw) ? raw : isRecord(raw) ? Object.entries(raw).map(([id, r]) => ({ id, ...r })) : [];
    list = all
      .filter((r): r is Role => isRecord(r) && typeof r.name === "string")
      .map((r) => ({ ...r, id: String(r.id) }))
      .sort((a, b) => (b.position ?? 0) - (a.position ?? 0) || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  } catch {}
  guildRoles.set(guild, list);
  return list;
};

/// The member's roles, highest first, without @everyone.
const memberRolesSorted = async (guild: string, user: string) => {
  const ids = await rolesOfMember(guild, user);
  if (!ids?.length) return [];
  const have = new Set(ids);
  return (await rolesOfGuild(guild)).filter((r) => r.id !== guild && have.has(r.id));
};

const colorOf = (role: Role) => {
  const color = role.colors?.primary_color ?? role.color ?? 0;
  return color ? (0xff000000 | color) >>> 0 : undefined;
};

const accessory = phoenix.ui.addMessageAccessory({
  placement: "header",
  async render(ctx) {
    const author = await authorOf(ctx);
    if (!author?.guild || (author.bot && !settings.showBots)) return null;
    const role = (await memberRolesSorted(author.guild, author.user)).find((r) => !hidden.has(r.id));
    if (!role) return null;
    const color = settings.useRoleColor ? colorOf(role) : undefined;
    return color ? { text: role.name, color } : role.name;
  },
});

/* Redrawing after role changes, at most once a second. */

let redrawTimer: number | undefined;
function redraw() {
  if (redrawTimer !== undefined) return;
  redrawTimer = setTimeout(() => {
    redrawTimer = undefined;
    accessory.update?.();
  }, 1000);
}

const on = (sig: Phoenix.Sig<unknown> | undefined, fn: (payload: any) => void) => sig && phoenix.on(sig, fn);
const { gateway } = phoenix;
const forgetGuild = (p: any) => {
  const guild = p?.guild_id ?? p?.id;
  if (typeof guild !== "string") return;
  guildRoles.delete(guild);
  redraw();
};
on(gateway.guildRoleCreate, forgetGuild);
on(gateway.guildRoleUpdate, forgetGuild);
on(gateway.guildRoleDelete, forgetGuild);
on(gateway.guildUpdate, forgetGuild);
on(gateway.guildCreate, forgetGuild);
on(gateway.guildMemberUpdate, (p) => {
  const user = p?.user?.id;
  if (typeof p?.guild_id !== "string" || typeof user !== "string") return;
  rememberMember(p.guild_id, user, p.roles);
  redraw();
});

phoenix.ui.addMessageAction({
  label: "Hide or show roles in chat",
  icon: "res://ic_mana_eye_plus",
  async visible(ctx) {
    const author = await authorOf(ctx);
    return !!author?.guild && (await memberRolesSorted(author.guild, author.user)).length > 0;
  },
  onPress(ctx) {
    (async () => {
      const author = await authorOf(ctx);
      if (!author?.guild) return;
      const roles = await memberRolesSorted(author.guild, author.user);
      if (!roles.length) {
        phoenix.ui.toast("This member's roles are not cached");
        return;
      }
      const picked = await phoenix.ui.choose({
        title: "Roles shown in chat",
        options: roles.map((r) => ({
          label: hidden.has(r.id) ? `Show ${r.name}` : `Hide ${r.name}`,
          icon: "res://ic_mana_eye_plus",
        })),
      });
      const role = roles[picked];
      if (!role) return;
      if (hidden.has(role.id)) hidden.delete(role.id);
      else hidden.add(role.id);
      saveHidden();
      redraw();
      phoenix.ui.toast(hidden.has(role.id) ? `${role.name} is hidden in chat` : `${role.name} shows in chat`);
    })().catch((e) => phoenix.log.error("show-roles-in-chat:", e));
  },
});

phoenix.onUnload(() => {
  if (redrawTimer !== undefined) clearTimeout(redrawTimer);
});
