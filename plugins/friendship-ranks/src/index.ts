// Port of FriendshipRanks from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { friend } from "./icons";
import { rankFor } from "./ranks";

const { gateway } = phoenix;
const mobile = phoenix.platform === "android" || phoenix.platform === "ios";

const settings = phoenix.settings.define({
  showFriendsInChat: {
    type: "switch",
    title: "Show friends in chat",
    description: "A friend icon after the names of friends in messages",
    default: false,
    onChange: (on) => chat(on),
  },
});

const FRIEND = 1;

/// Friends and when the friendship started (ms, or NaN when unknown).
const friends = new Map<string, number>();

const plain = (id: unknown) => {
  const text = String(id ?? "").split(":").pop() ?? "";
  return /^\d{1,20}$/.test(text) ? BigInt(text).toString() : undefined;
};

const read = (r: Record<string, unknown>) => {
  const id = plain(r.id ?? r.user_id ?? (r.user as { id?: unknown } | undefined)?.id);
  if (!id) return;
  if (Number(r.type) === FRIEND) friends.set(id, Date.parse(String(r.since ?? "")));
  else friends.delete(id);
  header?.update?.(id);
};

async function load() {
  const rows = await phoenix.stores
    .sql<{ k: string; v: string }>("SELECT k, CAST(v AS TEXT) AS v FROM relationships")
    .catch(() => []);
  for (const { k, v } of rows) {
    try {
      read({ id: k, ...(JSON.parse(v) as Record<string, unknown>) });
    } catch {}
  }
  // The cache may not keep `since`; Discord's own list has it.
  if (rows.length && [...friends.values()].some(Number.isFinite)) return;
  const res = await phoenix.discord.get("/users/@me/relationships");
  if (!res.ok) return;
  const list = res.json<Record<string, unknown>[]>();
  if (Array.isArray(list)) list.forEach(read);
}
load().catch((err) => phoenix.log.warn(`reading friends: ${err}`));

const on = (name: string) => {
  const sig = gateway[name];
  if (sig) phoenix.on(sig, (p) => p && typeof p === "object" && read(p as Record<string, unknown>));
};
on("relationshipAdd");
on("relationshipUpdate");
const removed = gateway.relationshipRemove;
if (removed) {
  phoenix.on(removed, (p) => {
    const id = plain((p as { id?: unknown } | null)?.id);
    if (id && friends.delete(id)) header?.update?.(id);
  });
}

/* A profile badge for the friendship's rank. */

const toHex = (s: string) => [...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");

// Phoenix caches badges by id, so each rank gets its own, clear of other plugins' ids.
function badgeId(text: string) {
  let hash = 2166136261;
  for (const c of text) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return String(1_100_000_000 + ((hash >>> 0) % 900_000_000));
}

phoenix.discord.onResponse({ method: "GET", pathPrefix: "/users/", pathSuffix: "/profile" }, (res) => {
  if (res.status < 200 || res.status >= 300) return;
  const id = res.path.match(/^\/users\/(\d+)\/profile/)?.[1];
  const since = id ? friends.get(id) : undefined;
  const rank = since === undefined ? undefined : rankFor(since);
  if (!rank) return;
  const data = res.json<Record<string, unknown>>();
  if (!data || typeof data !== "object") return;
  const badge = {
    id: badgeId(`friendship-ranks:${rank.title}`),
    description: `${rank.title}: ${rank.description}`,
    icon: `phx_u_${toHex(rank.icon)}`,
    simple_icon_url: rank.icon,
  };
  data.badges = [...(Array.isArray(data.badges) ? data.badges : []), badge];
  return { body: data };
});

/* A friend icon in message headers. */

let header: Phoenix.Remover | undefined;
function chat(on: boolean) {
  if (on && !header) {
    header = phoenix.ui.addMessageHeaderDecoration?.({
      render: ({ userId }) =>
        friends.has(userId)
          ? { text: "Friend", icons: [{ svg: friend.svg, color: 0xff949ba4, ...(mobile ? { uri: friend.png } : {}) }] }
          : null,
    });
  } else if (!on && header) {
    header();
    header = undefined;
  }
}
chat(settings.showFriendsInChat);
