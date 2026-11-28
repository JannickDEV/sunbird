// Port of MutualGroupDMs from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

const GROUP_DM = 3;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.replace(/^0+/, "");
const json = (path: string) => `json_extract(CAST(c.v AS TEXT), '$.${path}')`;

interface Group {
  id: string;
  name: string;
  icon: string | null;
  members: number;
}

async function selfId() {
  const rows = await sql<{ v: string }>("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'me' LIMIT 1");
  try {
    return rows[0] ? (JSON.parse(rows[0].v)?.id as string | undefined) : undefined;
  } catch {
    return;
  }
}

/// Names for users in Phoenix's cache, display name first.
async function names(ids: string[]) {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = await sql<{ k: string; n: string | null }>(
    `SELECT k, COALESCE(NULLIF(json_extract(CAST(v AS TEXT), '$.global_name'), ''), json_extract(CAST(v AS TEXT), '$.username')) AS n FROM users WHERE k IN (${ids
      .map(() => "?")
      .join(",")})`,
    ...ids.map(pad),
  );
  for (const row of rows) if (row.n) out.set(unpad(row.k), row.n);
  return out;
}

/// Group DMs in Phoenix's cache that `userId` is in, most recently active first.
async function mutualGroups(userId: string): Promise<Group[]> {
  // Recipients are matched as text so ids above 2^53 compare exactly.
  const rows = await sql<{ k: string; name: string | null; icon: string | null; recipients: string | null }>(
    `SELECT c.k AS k, ${json("name")} AS name, ${json("icon")} AS icon, ${json("recipient_ids")} AS recipients
     FROM channels c
     WHERE ${json("type")} = ${GROUP_DM}
       AND EXISTS (SELECT 1 FROM json_each(CAST(c.v AS TEXT), '$.recipient_ids') r WHERE CAST(r.value AS TEXT) = ?)
     ORDER BY CAST(COALESCE(${json("last_message_id")}, '0') AS INTEGER) DESC`,
    userId,
  );
  const recipients = rows.map((r) => r.recipients?.match(/\d+/g) ?? []);
  const unnamed = new Set(rows.flatMap((r, i) => (r.name ? [] : recipients[i].slice(0, 4))));
  const known = await names([...unnamed]);
  return rows.map((r, i) => ({
    id: unpad(r.k.split(":").pop() ?? ""),
    name:
      r.name ||
      recipients[i]
        .slice(0, 4)
        .map((id) => known.get(id) ?? id)
        .join(", ") + (recipients[i].length > 4 ? ", ..." : ""),
    icon: r.icon,
    // The recipients leave you out.
    members: recipients[i].length + 1,
  }));
}

const iconUrl = (g: Group) =>
  g.icon ? `https://cdn.discordapp.com/channel-icons/${g.id}/${g.icon}.png?size=64` : undefined;

phoenix.ui.addProfileTab({
  title: "Mutual Groups",
  async render({ userId }): Promise<Phoenix.ProfileBlock[]> {
    if (!userId) return [];
    if (userId === (await selfId())) return [{ type: "text", text: "These are your own groups." }];
    const groups = await mutualGroups(userId);
    if (!groups.length) return [{ type: "text", text: "You don't have any group chats in common." }];
    return [
      { type: "text", text: `${groups.length} mutual group${groups.length === 1 ? "" : "s"}` },
      ...groups.map(
        (g): Phoenix.ProfileBlock => ({
          type: "entry",
          avatar: iconUrl(g),
          title: g.name,
          subtitle: `${g.members} members`,
          text: "",
          actions: [
            {
              label: "Copy link",
              onPress() {
                phoenix.ui.copy(`https://discord.com/channels/@me/${g.id}`);
                phoenix.ui.toast("Copied the group link");
              },
            },
          ],
        }),
      ),
    ];
  },
});
