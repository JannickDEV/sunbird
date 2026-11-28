// Port of IRememberYou from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

const { gateway } = phoenix;

interface Person {
  id: string;
  username: string;
  tag: string;
  owner?: boolean;
  updatedAt: number;
}

interface Group {
  id: string;
  name: string;
  users: Record<string, Person>;
}

const KEY = "data";
const MEMBER_LIMIT = 1000;
const SAVE_MS = 5000;

const groups: Record<string, Group> = phoenix.storage.get<Record<string, Group>>(KEY) ?? {};
let me: string | undefined;
let timer: number | undefined;

const save = () => {
  timer = undefined;
  phoenix.storage.set(KEY, groups);
};
const schedule = () => {
  if (timer === undefined) timer = setTimeout(save, SAVE_MS);
};

const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.replace(/^0+/, "");
const parse = (v: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};

const tag = (u: { username?: unknown; discriminator?: unknown }) =>
  !u.discriminator || u.discriminator === "0" ? String(u.username) : `${u.username}#${u.discriminator}`;

function add(user: Phoenix.User | undefined, guildId: string | undefined, guildName: string | undefined, owner = false) {
  if (!user?.id || !user.username || user.bot || user.id === me) return;
  const key = guildId ?? "dm";
  const group = (groups[key] ??= { id: key, name: guildName ?? (guildId ? `server ${guildId}` : "dm"), users: {} });
  if (guildName) group.name = guildName;
  const old = group.users[user.id];
  group.users[user.id] = {
    id: user.id,
    username: user.username,
    tag: tag(user),
    owner: owner || old?.owner || undefined,
    updatedAt: Date.now(),
  };
  schedule();
}

/* Who you reply to or mention, from the messages you send. */

const guildNames = new Map<string, string>();

phoenix.on(gateway.messageCreate, (m) => {
  if (!me || m?.author?.id !== me) return;
  const name = m.guild_id ? guildNames.get(m.guild_id) : undefined;
  if (m.referenced_message?.author) add(m.referenced_message.author, m.guild_id, name);
  for (const user of m.mentions ?? []) add(user, m.guild_id, name);
});

/* Server owners, and the members of servers you own, from Phoenix's cache. */

async function users(ids: string[]) {
  const out = new Map<string, Phoenix.User>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const rows = await phoenix.stores.sql<{ k: string; v: string }>(
      `SELECT k, CAST(v AS TEXT) AS v FROM users WHERE substr(k, -20) IN (${chunk.map(() => "?").join(",")})`,
      ...chunk.map(pad),
    );
    for (const row of rows) {
      const v = parse(row.v);
      if (v) out.set(unpad(row.k.slice(-20)), { ...(v as unknown as Phoenix.User), id: unpad(row.k.slice(-20)) });
    }
  }
  return out;
}

async function guilds() {
  let rows: { k: string; name: unknown; owner: unknown }[];
  try {
    rows = await phoenix.stores.sql(
      "SELECT k, coalesce(json_extract(CAST(v AS TEXT), '$.properties.name'), json_extract(CAST(v AS TEXT), '$.name')) AS name," +
        " coalesce(json_extract(CAST(v AS TEXT), '$.properties.owner_id'), json_extract(CAST(v AS TEXT), '$.owner_id')) AS owner" +
        " FROM guilds",
    );
  } catch {
    // Older Android SQLite builds lack json_extract.
    const raw = await phoenix.stores.sql<{ k: string; v: string }>("SELECT k, CAST(v AS TEXT) AS v FROM guilds");
    rows = raw.map(({ k, v }) => {
      const guild = parse(v) ?? {};
      const props = (guild.properties ?? {}) as Record<string, unknown>;
      return { k, name: props.name ?? guild.name, owner: props.owner_id ?? guild.owner_id };
    });
  }
  return rows.map((row) => ({
    id: unpad(row.k),
    name: typeof row.name === "string" ? row.name : `server ${unpad(row.k)}`,
    owner: typeof row.owner === "string" ? row.owner : undefined,
  }));
}

async function scan() {
  const list = await guilds();
  for (const g of list) guildNames.set(g.id, g.name);
  const owners = await users([...new Set(list.map((g) => g.owner).filter((id): id is string => !!id))]);
  for (const g of list) if (g.owner) add(owners.get(g.owner), g.id, g.name, true);
  for (const g of list.filter((g) => g.owner === me)) {
    const keys = await phoenix.stores.sql<{ k: string }>(
      `SELECT k FROM members WHERE k LIKE ? LIMIT ${MEMBER_LIMIT}`,
      `${pad(g.id)}:%`,
    );
    const found = await users(keys.map((row) => unpad(row.k.slice(-20))));
    for (const user of found.values()) add(user, g.id, g.name);
  }
}

phoenix.discord
  .me()
  .then((user) => {
    me = user?.id;
    if (me) return scan();
  })
  .catch((err) => phoenix.log.warn(`reading servers: ${err}`));

/* The list. */

let page: Phoenix.PageHandle | undefined;

function show(filter = "") {
  const needle = filter.trim().toLowerCase();
  const sections: Phoenix.PageSection[] = [];
  let total = 0;
  const sorted = Object.values(groups).sort((a, b) => (a.id === "dm" ? -1 : b.id === "dm" ? 1 : a.name.localeCompare(b.name)));
  for (const group of sorted) {
    const people = Object.values(group.users)
      .filter((p) => !needle || p.tag.toLowerCase().includes(needle) || p.username.toLowerCase().includes(needle) || p.id === needle)
      .sort((a, b) => a.tag.localeCompare(b.tag));
    if (!people.length) continue;
    total += people.length;
    const title = `${group.id === "dm" ? "Direct messages" : group.name} (${people.length})`;
    sections.push({
      type: "text",
      title,
      text: people.map((p) => `${p.tag}${p.owner ? " (owner)" : ""} · ${p.id}`).join("\n"),
    });
    sections.push({
      type: "buttons",
      buttons: [
        {
          label: "Copy user IDs",
          icon: "message.actions.copy_id",
          onPress: () => {
            phoenix.ui.copy(people.map((p) => p.id).join("\n"));
            phoenix.ui.toast(`Copied ${people.length} IDs`);
          },
        },
        ...(group.id === "dm"
          ? []
          : [
              {
                label: "Copy server ID",
                onPress: () => {
                  phoenix.ui.copy(group.id);
                  phoenix.ui.toast("Server ID copied to clipboard");
                },
              },
            ]),
      ],
    });
  }
  sections.unshift({
    type: "text",
    text: total
      ? `${total} people${needle ? ` matching "${filter.trim()}"` : ""}. Send /i-remember-you with a name to filter.`
      : needle
        ? `Nobody matches "${filter.trim()}".`
        : "Nobody saved yet. People you reply to or mention, server owners and members of servers you own show up here.",
  });
  page?.close();
  page = phoenix.ui.openPage({ title: "I Remember You", sections });
}

phoenix.settings.define({
  open: { type: "button", title: "Show saved people", onPress: () => show() },
});

phoenix.commands.register({
  name: "i-remember-you",
  description: "Lists everyone you have talked with, saved on this device",
  icon: "res://ic_mana_contacts",
  execute: (args) => void show(args),
});

phoenix.onUnload(() => {
  if (timer !== undefined) {
    clearTimeout(timer);
    save();
  }
  page?.close();
});
