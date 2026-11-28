// Port of ServerInfo from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

const FRIEND = 1;
const BLOCKED = 2;
const CATEGORY = 4;
const LIST_MAX = 100;
const VERIFICATION = ["None", "Low", "Medium", "High", "Highest"];
const DISCORD_EPOCH = 1420070400000n;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.replace(/^0+/, "");
// Ids read as text, since JSON numbers above 2^53 lose precision in JS.
const text = (path: string) => `CAST(json_extract(CAST(v AS TEXT), '$.${path}') AS TEXT)`;
// Phoenix's member keys are `guild:user`, both padded to 20 digits.
const guildRange = (guild: string) => [`${pad(guild)}:`, `${pad(guild)};`];

const settings = phoenix.settings.define({
  sorting: {
    type: "select",
    title: "Sort people by",
    options: [
      { value: "displayname", label: "Display name" },
      { value: "username", label: "Username" },
      { value: "none", label: "Don't sort" },
    ],
    default: "displayname",
  },
});

interface Person {
  id: string;
  username: string;
  globalName: string | null;
}

const createdAt = (id: string) => Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
const date = (ms: number) =>
  Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC` : "-";
const label = (p: Person) =>
  p.globalName && p.globalName !== p.username ? `${p.globalName} (@${p.username})` : `@${p.username}`;

const sortPeople = (people: Person[]) => {
  const by = settings.sorting;
  if (by === "username") people.sort((a, b) => a.username.localeCompare(b.username));
  else if (by === "displayname")
    people.sort((a, b) => (a.globalName || a.username).localeCompare(b.globalName || b.username));
  return people;
};

const chunks = <T>(list: T[], size = 400) => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

/// Names from Phoenix's user cache; ids it doesn't know show as ids.
async function people(ids: string[]): Promise<Map<string, Person>> {
  const out = new Map<string, Person>(ids.map((id) => [id, { id, username: id, globalName: null }]));
  for (const part of chunks(ids)) {
    const rows = await sql<{ k: string; username: string | null; global_name: string | null }>(
      `SELECT k, ${text("username")} AS username, ${text("global_name")} AS global_name FROM users WHERE k IN (${part
        .map(() => "?")
        .join(",")})`,
      ...part.map(pad),
    );
    for (const row of rows) {
      const id = unpad(row.k);
      if (row.username) out.set(id, { id, username: row.username, globalName: row.global_name });
    }
  }
  return out;
}

async function guildOf(channel: string | null) {
  if (!channel) return;
  const rows = await sql<{ k: string }>("SELECT k FROM channels WHERE k LIKE ? LIMIT 1", `%:${pad(channel)}`);
  return rows[0] ? unpad(rows[0].k.split(":")[0]) || undefined : undefined;
}

async function selfId() {
  const rows = await sql<{ v: string }>("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'me' LIMIT 1");
  try {
    return rows[0] ? (JSON.parse(rows[0].v)?.id as string | undefined) : undefined;
  } catch {
    return;
  }
}

const FIELDS = [
  "name",
  "description",
  "owner_id",
  "icon",
  "banner",
  "vanity_url_code",
  "preferred_locale",
  "verification_level",
  "premium_tier",
  "premium_subscription_count",
  "joined_at",
  "member_count",
] as const;
type Guild = Partial<Record<(typeof FIELDS)[number], string | null>>;

/// The guild's fields, which Phoenix keeps either under `properties` or at the top.
async function loadGuild(id: string): Promise<{ guild: Guild; roles: number } | undefined> {
  const columns = FIELDS.map((f) => `COALESCE(${text(`properties.${f}`)}, ${text(f)}) AS ${f}`).join(", ");
  const rows = await sql<Guild & { roles: number }>(
    `SELECT ${columns}, (SELECT COUNT(*) FROM json_each(CAST(v AS TEXT), '$.roles')) AS roles FROM guilds WHERE k = ? LIMIT 1`,
    pad(id),
  );
  if (!rows[0]) return;
  const { roles, ...guild } = rows[0];
  return { guild, roles: Number(roles) || 0 };
}

async function memberIds(guild: string) {
  const [from, to] = guildRange(guild);
  const rows = await sql<{ u: string }>("SELECT substr(k, 22) AS u FROM members WHERE k >= ? AND k < ?", from, to);
  return new Set(rows.map((r) => unpad(r.u)));
}

const listSection = (title: string, list: Person[], note?: string): Phoenix.PageSection => {
  const shown = list.slice(0, LIST_MAX).map(label);
  if (list.length > LIST_MAX) shown.push(`and ${list.length - LIST_MAX} more`);
  return {
    type: "text",
    title: `${title} (${list.length})`,
    text: shown.length ? shown.join("\n") + (note ? `\n\n${note}` : "") : note ?? "None",
  };
};

async function show(guildId: string) {
  const loaded = await loadGuild(guildId);
  if (!loaded) {
    phoenix.ui.toast("This server is not in Phoenix's cache");
    return;
  }
  const { guild, roles } = loaded;
  const [members, me] = await Promise.all([memberIds(guildId), selfId()]);
  const cachedNote = "Only members Phoenix has cached are counted.";

  // Relationships: friends and blocked users by type, ignored ones by flag.
  const rels = await sql<{ id: string | null; type: number | null; ignored: number | null }>(
    `SELECT ${text("user_id")} AS id, json_extract(CAST(v AS TEXT), '$.type') AS type, json_extract(CAST(v AS TEXT), '$.user_ignored') AS ignored FROM relationships`,
  );
  const friends: string[] = [];
  const blocked: string[] = [];
  const ignored: string[] = [];
  for (const r of rels) {
    if (!r.id || !members.has(r.id)) continue;
    if (r.type === FRIEND) friends.push(r.id);
    if (r.type === BLOCKED) blocked.push(r.id);
    if (r.ignored) ignored.push(r.id);
  }

  // Members of this server who share other servers with you, most shared first.
  const [from, to] = guildRange(guildId);
  const mutualRows = await sql<{ u: string; n: number }>(
    "SELECT substr(k, 22) AS u, COUNT(*) AS n FROM members WHERE substr(k, 22) IN (SELECT substr(k, 22) FROM members WHERE k >= ? AND k < ?) GROUP BY u HAVING n > 1 ORDER BY n DESC LIMIT ?",
    from,
    to,
    LIST_MAX,
  );
  const mutual = mutualRows.map((r) => ({ id: unpad(r.u), servers: Number(r.n) })).filter((m) => m.id !== me);

  const named = await people([
    ...new Set([...friends, ...blocked, ...ignored, ...mutual.map((m) => m.id), ...(guild.owner_id ? [guild.owner_id] : [])]),
  ]);
  const toPeople = (ids: string[]) => sortPeople(ids.map((id) => named.get(id)!));

  const [channels] = await sql<{ n: number }>(
    `SELECT COUNT(*) AS n FROM channels WHERE k >= ? AND k < ? AND COALESCE(json_extract(CAST(v AS TEXT), '$.type'), -1) != ${CATEGORY}`,
    from,
    to,
  );
  let joinedAt = guild.joined_at;
  if (!joinedAt && me) {
    const [row] = await sql<{ j: string | null }>(
      `SELECT ${text("joined_at")} AS j FROM members WHERE k = ? LIMIT 1`,
      `${pad(guildId)}:${pad(me)}`,
    );
    joinedAt = row?.j;
  }

  const owner = guild.owner_id ? named.get(guild.owner_id) : undefined;
  const info: [string, string][] = [
    ["Server owner", owner ? `${label(owner)}, ${owner.id}` : "-"],
    ["Created at", date(createdAt(guildId))],
    ["Joined at", joinedAt ? date(Date.parse(joinedAt)) : "-"],
    ["Vanity link", guild.vanity_url_code ? `discord.gg/${guild.vanity_url_code}` : "-"],
    ["Preferred locale", guild.preferred_locale || "-"],
    ["Verification level", VERIFICATION[Number(guild.verification_level)] ?? "?"],
    ["Server boosts", `${guild.premium_subscription_count ?? 0} (Level ${guild.premium_tier ?? 0})`],
    ["Members", guild.member_count ? String(guild.member_count) : "?"],
    ["Channels", channels?.n ? String(channels.n) : "?"],
    // Without @everyone.
    ["Roles", String(Math.max(0, roles - 1))],
    ["Server id", guildId],
  ];
  const infoText = info.map(([k, v]) => `${k}: ${v}`).join("\n");

  const media = (kind: "icons" | "banners", hash: string | null | undefined, size: number) =>
    hash ? `https://cdn.discordapp.com/${kind}/${guildId}/${hash}.${hash.startsWith("a_") ? "gif" : "png"}?size=${size}` : undefined;
  const icon = media("icons", guild.icon, 512);
  const banner = media("banners", guild.banner, 1024);
  const openOrCopy = (url: string, what: string) => () => {
    if (phoenix.ui.openUrl) phoenix.ui.openUrl(url);
    else {
      phoenix.ui.copy(url);
      phoenix.ui.toast(`Copied the ${what} link`);
    }
  };
  const verb = phoenix.ui.openUrl ? "Open" : "Copy";
  const buttons: Phoenix.PageButton[] = [
    {
      label: "Copy info",
      icon: "message.actions.copy_text",
      onPress() {
        phoenix.ui.copy(`${guild.name ?? "Server"}\n${infoText}`);
        phoenix.ui.toast("Copied server info");
      },
    },
  ];
  if (icon) buttons.push({ label: `${verb} icon`, onPress: openOrCopy(icon, "icon") });
  if (banner) buttons.push({ label: `${verb} banner`, onPress: openOrCopy(banner, "banner") });

  const sections: Phoenix.PageSection[] = [];
  if (guild.description) sections.push({ type: "text", text: guild.description });
  sections.push({ type: "text", title: "Server info", text: infoText }, { type: "buttons", buttons });
  sections.push(listSection("Friends", toPeople(friends), cachedNote));
  const mutualPeople = sortPeople(
    mutual.map((m) => ({ ...named.get(m.id)!, servers: m.servers })),
  ) as (Person & { servers: number })[];
  sections.push({
    type: "text",
    title: `Mutual members (${mutualPeople.length})`,
    text: mutualPeople.length
      ? `${mutualPeople.map((p) => `${label(p)}, ${p.servers} servers`).join("\n")}\n\n${cachedNote}`
      : `None found. ${cachedNote}`,
  });
  sections.push(listSection("Blocked users", toPeople(blocked), cachedNote));
  sections.push(listSection("Ignored users", toPeople(ignored), cachedNote));

  phoenix.ui.openPage({ title: guild.name ?? "Server info", sections });
}

const run = (guild: string | undefined) => {
  if (!guild) {
    phoenix.ui.toast("Open a server channel first");
    return;
  }
  show(guild).catch((e) => {
    phoenix.log.error("server-info:", e);
    phoenix.ui.toast("Couldn't read this server from the cache");
  });
};

phoenix.ui.addHeaderButton({
  icon: "res://ic_mana_book",
  label: "Server info",
  async onPress(ctx) {
    run(await guildOf(ctx.channelId).catch(() => undefined));
  },
});

phoenix.commands.register({
  name: "serverinfo",
  description: "Shows info about this server, or the server with the given id",
  async execute(args, ctx) {
    const id = args.trim();
    run(/^\d+$/.test(id) ? id : await guildOf(ctx.channelId).catch(() => undefined));
  },
});
