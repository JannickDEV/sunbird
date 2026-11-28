// Port of ReadAllNotificationsButton from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

import { type ChannelRow, chunks, readPositions, serverChannels, unread } from "./unread";

// Discord's own client acknowledges at most 100 channels per bulk request.
const BATCH = 100;
// Five requests a second apart: enough for the channels with recent messages, gentle on limits.
const MAX_CHANNELS = 500;
const GAP_MS = 1000;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const json = (path: string) => `json_extract(CAST(v AS TEXT), '$.${path}')`;
// Only the two fields used, so the whole channel table is not copied into the plugin.
const SLIM = `SELECT k, json_object('type', ${json("type")}, 'last_message_id', ${json("last_message_id")}) AS v FROM channels`;
// Older Android SQLite builds lack the JSON functions.
const FULL = "SELECT k, CAST(v AS TEXT) AS v FROM channels";

/** Phoenix's read state table, when its cache has one; its name is not documented. */
async function readStateTable(): Promise<string | null> {
  const rows = await sql<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%read%state%' LIMIT 1",
  ).catch(() => []);
  const name = rows[0]?.name;
  return name && /^\w+$/.test(name) ? name : null;
}

async function collect(): Promise<ReturnType<typeof unread> & { exact: boolean }> {
  const channels = serverChannels(await sql<ChannelRow>(SLIM).catch(() => sql<ChannelRow>(FULL)));
  const table = await readStateTable();
  const read = table
    ? readPositions(await sql<ChannelRow>(`SELECT k, CAST(v AS TEXT) AS v FROM ${table}`).catch(() => []))
    : null;
  return { ...unread(channels, read, MAX_CHANNELS), exact: !!read?.size };
}

let running = false;

async function readAll(): Promise<void> {
  if (running) {
    phoenix.ui.toast("Already marking channels as read");
    return;
  }
  running = true;
  try {
    const { targets, total, exact } = await collect();
    if (!targets.length) {
      phoenix.ui.toast("Nothing unread");
      return;
    }
    const what = exact ? "unread server channels" : "server channels with messages";
    const capped = total > targets.length ? ` (the ${targets.length} most recently active of ${total})` : "";
    const picked = await phoenix.ui.choose({
      title: "Mark all as read?",
      message: `Marks ${targets.length} ${what} as read${capped}.`,
      options: ["Mark as read", "Cancel"],
    });
    if (picked !== 0) return;

    let done = 0;
    for (const batch of chunks(targets, BATCH)) {
      if (done) await sleep(GAP_MS);
      const res = await phoenix.discord.post("/read-states/ack-bulk", {
        read_states: batch.map((t) => ({ channel_id: t.channelId, message_id: t.messageId, read_state_type: 0 })),
      });
      if (!res.ok) {
        phoenix.ui.toast(`Discord refused after ${done} channels (${res.status})`);
        return;
      }
      done += batch.length;
    }
    phoenix.ui.toast(`Marked ${done} channels as read`);
  } catch (err) {
    phoenix.log.warn(`read all failed: ${err}`);
    phoenix.ui.toast("Could not mark channels as read");
  } finally {
    running = false;
  }
}

const press = () => void readAll();

let button: Phoenix.ButtonRemover | null = null;
function syncButton(on: boolean): void {
  if (on && !button) {
    button = phoenix.ui.addHeaderButton({ icon: "res://ic_mana_checkmark_large", label: "Read All", onPress: press });
  } else if (!on && button) {
    button();
    button = null;
  }
}

const settings = phoenix.settings.define({
  headerButton: {
    type: "switch",
    title: "Button in the channel header",
    description: "Discord's server list can't take plugin buttons, so it sits in the chat header",
    default: true,
    onChange: syncButton,
  },
  now: {
    type: "button",
    title: "Read all now",
    description: "Also available as /readall",
    onPress: press,
  },
});

syncButton(settings.headerButton);

phoenix.commands.register({
  name: "readall",
  description: "Mark every server channel as read",
  execute() {
    press();
  },
});
