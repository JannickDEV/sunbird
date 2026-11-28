// Port of Ghosted from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { ghost, ghostQuestion } from "./icons";

const { gateway } = phoenix;
const mobile = phoenix.platform === "android" || phoenix.platform === "ios";

const settings = phoenix.settings.define({
  showIndicator: {
    type: "switch",
    title: "Show the ghost counter",
    description: "A header button listing the DMs you haven't answered",
    default: true,
    onChange: () => refresh(),
  },
  showDmIcons: {
    type: "switch",
    title: "Show ghost icons on DMs",
    description: "Next to the person in the DM list (and wherever their name has member decorations)",
    default: true,
    onChange: () => decoration?.update?.(),
  },
  ignoreGroupDms: { type: "switch", title: "Ignore group DMs", default: false, onChange: () => refresh() },
  exemptedChannels: {
    type: "text",
    title: "Exempted channels",
    description: "DM channel IDs separated by commas",
    default: "",
    onChange: () => refresh(),
  },
  ignoreBots: { type: "switch", title: "Ignore DMs from bots", default: true, onChange: () => refresh() },
  maxInactiveTimeMs: {
    type: "select",
    title: "Only ghost DMs active within",
    options: [
      { value: "0", label: "No limit" },
      { value: "3600000", label: "1 hour" },
      { value: "86400000", label: "1 day" },
      { value: "604800000", label: "1 week" },
      { value: "2592000000", label: "1 month" },
    ],
    default: "0",
    onChange: () => refresh(),
  },
});

const DM = 1;
const GROUP_DM = 3;

interface Dm {
  type: number;
  recipients: string[];
  name?: string;
}

interface Last {
  id: string;
  author: string;
  bot: boolean;
  question: boolean;
  at: number;
}

const dms = new Map<string, Dm>();
const last = new Map<string, Last>();
const names = new Map<string, string>();
/// DMs unghosted by hand, with their last message then, so a new message ghosts them again.
const cleared = new Map<string, string>(Object.entries(phoenix.storage.get<Record<string, string>>("cleared") ?? {}));
let me: string | undefined;

const saveCleared = () => phoenix.storage.set("cleared", Object.fromEntries(cleared));

const exempt = (id: string, dm: Dm) =>
  settings.exemptedChannels.split(",").map((s) => s.trim()).includes(id) ||
  (settings.ignoreGroupDms && dm.type === GROUP_DM);

const ghosted = (id: string) => {
  const dm = dms.get(id);
  const msg = last.get(id);
  if (!dm || !msg || !me || msg.author === me || exempt(id, dm)) return false;
  if (settings.ignoreBots && msg.bot) return false;
  const window = Number(settings.maxInactiveTimeMs);
  if (window > 0 && Date.now() - msg.at > window) return false;
  return cleared.get(id) !== msg.id;
};

const ghostedChannels = () => [...dms.keys()].filter(ghosted).sort((a, b) => (last.get(b)?.at ?? 0) - (last.get(a)?.at ?? 0));

const recipientChannel = new Map<string, string>();

const decoration = phoenix.ui.addMemberDecoration?.({
  render({ userId }) {
    const channel = recipientChannel.get(userId);
    if (!settings.showDmIcons || !channel || !ghosted(channel)) return null;
    const question = last.get(channel)?.question === true;
    const icon = question ? ghostQuestion : ghost;
    return {
      text: "👻",
      icons: [{ svg: icon.svg, color: question ? 0xffff8000 : 0xff949ba4, ...(mobile ? { uri: icon.png } : {}) }],
    };
  },
});

let header: Phoenix.ButtonRemover | undefined;
let page: Phoenix.PageHandle | undefined;
let shownCount = -1;

const label = (count: number) => `Ghosted (${count})`;

function refresh(channel?: string) {
  const dm = channel ? dms.get(channel) : undefined;
  if (dm?.type === DM) decoration?.update?.(dm.recipients[0]);
  else if (!channel) decoration?.update?.();
  const count = ghostedChannels().length;
  if (settings.showIndicator && count > 0) {
    if (!header) {
      header = phoenix.ui.addHeaderButton({ icon: "res://ic_mana_chat_notification", label: label(count), onPress: showPage });
    } else if (count !== shownCount) {
      header.update({ label: label(count) });
    }
    shownCount = count;
  } else if (header) {
    header();
    header = undefined;
    shownCount = -1;
  }
}

const displayName = (id: string) => {
  const dm = dms.get(id);
  if (!dm) return "Unknown";
  if (dm.type === GROUP_DM) return dm.name || "Unnamed group";
  return names.get(dm.recipients[0] ?? "") ?? "Unknown user";
};

const date = (at: number) => {
  const d = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${two(d.getMonth() + 1)}/${two(d.getDate())}/${String(d.getFullYear()).slice(-2)}`;
};

function unghost(id: string) {
  const msg = last.get(id);
  if (!msg) return;
  cleared.set(id, msg.id);
  saveCleared();
  refresh(id);
}

function showPage() {
  const list = ghostedChannels();
  const sections: Phoenix.PageSection[] = [];
  if (!list.length) sections.push({ type: "text", text: "No ghosts here!" });
  else {
    sections.push({
      type: "buttons",
      buttons: [
        {
          label: "Unghost all",
          danger: true,
          onPress: () => {
            list.forEach(unghost);
            showPage();
          },
        },
      ],
    });
  }
  const openUrl = phoenix.ui.openUrl;
  for (const id of list) {
    const msg = last.get(id)!;
    const buttons: Phoenix.PageButton[] = [];
    if (openUrl) buttons.push({ label: "Open", onPress: () => openUrl(`discord://-/channels/@me/${id}`) });
    buttons.push({
      label: "Unghost",
      onPress: () => {
        unghost(id);
        showPage();
      },
    });
    sections.push({ type: "text", title: displayName(id), text: `Last message ${date(msg.at)}${msg.question ? ", asked you something" : ""}` });
    sections.push({ type: "buttons", buttons });
  }
  page?.close();
  page = phoenix.ui.openPage({ title: `Ghosted Users (${list.length})`, sections });
}

const setLast = (channel: string, msg: Last) => {
  const before = last.get(channel);
  if (before && BigInt(before.id) > BigInt(msg.id)) return;
  last.set(channel, msg);
  // A reply ends a manual unghost too, like the original.
  if (msg.author === me && cleared.delete(channel)) saveCleared();
};

/* Phoenix's cache: DM channels and their newest messages. */

const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.slice(-20).replace(/^0+/, "");
const parse = (v: string): Record<string, unknown> | undefined => {
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
};
const idList = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

async function rows(table: string, ids: string[]) {
  const out: { k: string; v: Record<string, unknown> }[] = [];
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const found = await phoenix.stores.sql<{ k: string; v: string }>(
      `SELECT k, CAST(v AS TEXT) AS v FROM ${table} WHERE substr(k, -20) IN (${chunk.map(() => "?").join(",")})`,
      ...chunk.map(pad),
    );
    for (const row of found) {
      const v = parse(row.v);
      if (v) out.push({ k: row.k, v });
    }
  }
  return out;
}

async function loadNames(users: string[]) {
  const missing = users.filter((id) => !names.has(id));
  for (const { k, v } of await rows("users", missing)) {
    names.set(unpad(k), String(v.global_name || v.username || "Unknown user"));
  }
}

const readLast = (m: Record<string, unknown>): Last | undefined => {
  const author = m.author as Phoenix.User | undefined;
  if (typeof m.id !== "string" || !author?.id) return;
  return {
    id: m.id,
    author: author.id,
    bot: author.bot === true,
    question: author.id !== me && typeof m.content === "string" && m.content.includes("?"),
    at: Date.parse(String(m.timestamp)) || Date.now(),
  };
};

async function load() {
  const channels = await phoenix.stores.sql<{ k: string; v: string }>(
    "SELECT k, CAST(v AS TEXT) AS v FROM channels WHERE k LIKE '00000000000000000000:%'",
  );
  const lastIds = new Map<string, string>();
  for (const { k, v } of channels) {
    const c = parse(v);
    const type = Number(c?.type);
    if (!c || (type !== DM && type !== GROUP_DM)) continue;
    const id = unpad(k);
    const recipients = idList(c.recipient_ids ?? (c.recipients as Phoenix.User[] | undefined)?.map((u) => u.id));
    dms.set(id, { type, recipients, name: typeof c.name === "string" ? c.name : undefined });
    if (type === DM && recipients[0]) recipientChannel.set(recipients[0], id);
    if (typeof c.last_message_id === "string") lastIds.set(c.last_message_id, id);
  }
  // Only messages Phoenix has cached, as the original only saw loaded ones.
  for (const { v } of await rows("messages", [...lastIds.keys()])) {
    const msg = readLast(v);
    const channel = msg && lastIds.get(msg.id);
    if (msg && channel) setLast(channel, msg);
  }
  await loadNames([...dms.values()].filter((dm) => dm.type === DM).map((dm) => dm.recipients[0]).filter(Boolean));
  refresh();
}

phoenix.discord
  .me()
  .then((user) => {
    me = user?.id;
    return load();
  })
  .catch((err) => phoenix.log.warn(`reading DMs: ${err}`));

phoenix.on(gateway.messageCreate, (m) => {
  if (!m?.id || m.guild_id) return;
  let dm = dms.get(m.channel_id);
  if (!dm) {
    if (m.channel_type !== DM && m.channel_type !== GROUP_DM) return;
    const other = m.author?.id !== me ? m.author?.id : undefined;
    dm = { type: m.channel_type, recipients: m.channel_type === DM && other ? [other] : [] };
    dms.set(m.channel_id, dm);
    if (dm.type === DM && other) recipientChannel.set(other, m.channel_id);
  }
  if (m.author && m.author.id !== me && dm.type === DM) names.set(m.author.id, m.author.global_name || m.author.username);
  const msg = readLast(m as unknown as Record<string, unknown>);
  if (!msg) return;
  setLast(m.channel_id, msg);
  refresh(m.channel_id);
});

phoenix.on(gateway.messageDelete, (p) => {
  // The message before it is unknown here, so the DM is left alone until the next one.
  if (p && last.get(p.channel_id)?.id === p.id) {
    last.delete(p.channel_id);
    refresh(p.channel_id);
  }
});

const channelDelete = gateway.channelDelete;
if (channelDelete) {
  phoenix.on(channelDelete, (p) => {
    const id = (p as { id?: string } | null)?.id;
    if (!id || !dms.has(id)) return;
    const dm = dms.get(id)!;
    dms.delete(id);
    last.delete(id);
    if (dm.type === DM) {
      recipientChannel.delete(dm.recipients[0]);
      decoration?.update?.(dm.recipients[0]);
    }
    refresh();
  });
}

phoenix.commands.register({
  name: "ghosted",
  description: "Lists the DMs you haven't answered",
  execute: () => void showPage(),
});

phoenix.onUnload(() => page?.close());
