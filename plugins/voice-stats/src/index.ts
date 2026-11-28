// Port of VoiceStats from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

import { Tracker, formatDuration, prune } from "./tracker";

const TOTALS = "totals";
const SAVE_MS = 30_000;
const MAX_USERS = 5000;
const MAX_WHERE = 50_000;
const TOP = 25;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const pad = (id: string) => id.padStart(20, "0");
const unpad = (key: string) => key.replace(/^0+/, "");
const desktop = phoenix.platform === "windows" || phoenix.platform === "linux" || phoenix.platform === "macos";

const tracker = new Tracker(phoenix.storage.get<Record<string, number>>(TOTALS) ?? {});

const save = () => {
  prune(tracker.totals, MAX_USERS);
  phoenix.storage.set(TOTALS, tracker.totals);
};

phoenix.settings.define({
  reset: {
    type: "button",
    title: "Reset all voice time",
    async onPress() {
      const picked = await phoenix.ui.choose({
        title: "Reset all voice time?",
        message: "Every saved total is cleared.",
        options: ["Reset", "Cancel"],
      });
      if (picked !== 0) return;
      for (const user of Object.keys(tracker.totals)) delete tracker.totals[user];
      const now = Date.now();
      for (const user of tracker.starts.keys()) tracker.starts.set(user, now);
      phoenix.storage.delete(TOTALS);
      phoenix.ui.toast("Voice time reset");
    },
  },
});

/* Saving every 30 seconds while you are in a channel, as the original does. */

let saveTimer: number | undefined;
const syncTimer = () => {
  if (tracker.channel && saveTimer === undefined) {
    saveTimer = setInterval(() => {
      if (tracker.flush(Date.now())) save();
    }, SAVE_MS);
  } else if (!tracker.channel && saveTimer !== undefined) {
    clearInterval(saveTimer);
    saveTimer = undefined;
  }
};

const apply = (user: unknown, channel: unknown) => {
  if (typeof user !== "string") return;
  if (tracker.where.size > MAX_WHERE && !tracker.where.has(user)) return;
  if (tracker.state(user, typeof channel === "string" ? channel : null, Date.now())) save();
  syncTimer();
};

const applyAll = (states: unknown) => {
  if (!Array.isArray(states)) return;
  for (const s of states) apply(s?.user_id, s?.channel_id);
};

sql<{ v: string }>("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'me' LIMIT 1")
  .then((rows) => {
    if (rows[0] && !tracker.self) tracker.self = JSON.parse(rows[0].v)?.id;
  })
  .catch(() => {});

const on = (sig: Phoenix.Sig<unknown> | undefined, fn: (payload: any) => void) => sig && phoenix.on(sig, fn);
const { gateway } = phoenix;

on(gateway.ready, (ready) => {
  if (typeof ready?.user?.id === "string") tracker.self = ready.user.id;
  for (const guild of Array.isArray(ready?.guilds) ? ready.guilds : []) applyAll(guild?.voice_states);
});
on(gateway.guildCreate, (guild) => applyAll(guild?.voice_states));
on(gateway.voiceStateUpdate, (state) => apply(state?.user_id, state?.channel_id));

/* Showing it. */

const text = (user: string) => {
  const seconds = tracker.live(user, Date.now());
  return seconds > 0 ? formatDuration(seconds) : null;
};

phoenix.ui.addProfileSection({
  title: "Voice Time",
  render: ({ userId }) => (userId && userId !== tracker.self ? text(userId) : null),
});

if (desktop) {
  // Desktop has no profile sections, so the time is a message action there.
  phoenix.ui.addMessageAction({
    label: "Voice time with author",
    icon: "res://ic_mana_headphones",
    onPress(ctx) {
      (async () => {
        let author = ctx.message?.author?.id;
        if (!author) {
          const rows = await sql<{ a: string | null }>(
            "SELECT CAST(json_extract(CAST(v AS TEXT), '$.author.id') AS TEXT) AS a FROM messages WHERE k LIKE ? LIMIT 1",
            `%:${pad(ctx.messageId)}`,
          );
          author = rows[0]?.a ?? undefined;
        }
        if (!author) return phoenix.ui.toast("This message is not cached");
        phoenix.ui.toast(`Voice time: ${text(author) ?? "none yet"}`);
      })().catch((e) => phoenix.log.error("voice-stats:", e));
    },
  });
}

phoenix.commands.register({
  name: "voicestats",
  description: "Lists who you have spent the most time in voice with",
  async execute() {
    const now = Date.now();
    const top = Object.keys({ ...tracker.totals, ...Object.fromEntries(tracker.starts) })
      .map((user) => [user, tracker.live(user, now)] as const)
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, TOP);
    const names = new Map<string, string>();
    if (top.length) {
      const rows = await sql<{ k: string; n: string | null }>(
        `SELECT k, COALESCE(NULLIF(json_extract(CAST(v AS TEXT), '$.global_name'), ''), json_extract(CAST(v AS TEXT), '$.username')) AS n FROM users WHERE k IN (${top
          .map(() => "?")
          .join(",")})`,
        ...top.map(([user]) => pad(user)),
      );
      for (const row of rows) if (row.n) names.set(unpad(row.k), row.n);
    }
    phoenix.ui.openPage({
      title: "Voice Time",
      sections: [
        {
          type: "text",
          title: tracker.channel ? "Counting now" : undefined,
          text: top.length
            ? top.map(([user, s], i) => `${i + 1}. ${names.get(user) ?? user}: ${formatDuration(s)}`).join("\n")
            : "No voice time yet. Time counts while you share a voice channel with someone.",
        },
      ],
    });
  },
});

phoenix.onUnload(() => {
  if (tracker.flush(Date.now())) save();
});
