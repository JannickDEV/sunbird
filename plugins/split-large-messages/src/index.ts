// Port of SplitLargeMessages from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

import { splitMessage, type SplitMode } from "./split";

const MESSAGE_LIMIT = 2000;
const NITRO_MESSAGE_LIMIT = 4000;
const NITRO = 2;
const SLOWMODE_BUFFER_MS = 250;
const DISCORD_EPOCH = 1420070400000n;
const SNOWFLAKE = /^\d{1,20}$/;

const settings = phoenix.settings.define({
  splitMode: {
    type: "select",
    title: "Split at",
    description: "The boundary to prefer when cutting a message",
    options: [
      { value: "newlines", label: "Newlines" },
      { value: "spaces", label: "Spaces" },
      { value: "characters", label: "Strict character limit" },
    ],
    default: "newlines",
  },
  sendDelay: {
    type: "number",
    title: "Delay between parts",
    description: "Seconds to wait between each part (0.5 to 10)",
    default: 1,
  },
  splitInSlowmode: {
    type: "switch",
    title: "Split in slowmode",
    description: "Allow splitting in channels with slowmode up to the maximum below",
    default: false,
  },
  slowmodeMax: {
    type: "number",
    title: "Maximum slowmode",
    description: "Seconds of slowmode up to which a message is still split",
    default: 5,
  },
});

// Read once at load and refreshed on every split, because onSend has to decide synchronously.
let premiumType: number | undefined;
const refreshPremium = () =>
  phoenix.discord
    .me()
    .then((user) => {
      if (user) premiumType = user.premium_type;
    })
    .catch(() => {});
void refreshPremium();

const limit = () => (premiumType === NITRO ? NITRO_MESSAGE_LIMIT : MESSAGE_LIMIT);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const nonce = () => ((BigInt(Date.now()) - DISCORD_EPOCH) << 22n).toString();

function mode(): SplitMode {
  const value = settings.splitMode;
  return value === "spaces" || value === "characters" ? value : "newlines";
}

function keepUnsent(rest: string, why: string): void {
  if (!rest) return;
  phoenix.ui.copy(rest);
  phoenix.ui.toast(`${why} The unsent text was copied to the clipboard.`);
}

async function slowmodeSeconds(channelId: string): Promise<number> {
  try {
    const res = await phoenix.discord.get(`/channels/${channelId}`);
    if (!res.ok) return 0;
    return Number(res.json<Phoenix.Channel>().rate_limit_per_user) || 0;
  } catch {
    return 0;
  }
}

async function sendSplit(channelId: string, text: string): Promise<void> {
  await refreshPremium();
  const max = limit();
  const slowmode = await slowmodeSeconds(channelId);
  // Moderators bypass slowmode, but their permissions are not known here, so slowmode always counts.
  if (slowmode > 0 && (!settings.splitInSlowmode || slowmode > settings.slowmodeMax)) {
    keepUnsent(text, "This channel's slowmode is too long to split the message.");
    return;
  }

  const chunks = splitMessage(text, max, mode()).filter((chunk) => chunk.trim());
  const configured = Math.min(10, Math.max(0.5, settings.sendDelay || 1)) * 1000;
  const delay = slowmode > 0 ? Math.max(configured, slowmode * 1000 + SLOWMODE_BUFFER_MS) : configured;

  // Each part waits for the previous one, so they arrive in order and a failure stops the rest.
  for (let i = 0; i < chunks.length; i++) {
    let ok = false;
    try {
      const res = await phoenix.discord.post(`/channels/${channelId}/messages`, {
        content: chunks[i],
        nonce: nonce(),
        tts: false,
      });
      ok = res.ok;
      if (!ok) phoenix.log.warn(`part ${i + 1}/${chunks.length} refused (${res.status})`);
    } catch (err) {
      phoenix.log.warn(`part ${i + 1}/${chunks.length} failed: ${err}`);
    }
    if (!ok) {
      keepUnsent(chunks.slice(i).join(""), `Only ${i}/${chunks.length} parts were sent.`);
      return;
    }
    if (i < chunks.length - 1) await sleep(delay);
  }
}

// Long messages sent back to back wait for each other instead of interleaving their parts.
let queue: Promise<void> = Promise.resolve();

phoenix.messages.onSend((text, ctx) => {
  if (text.length <= limit()) return;
  const channelId = ctx.channelId;
  if (!channelId || !SNOWFLAKE.test(channelId)) return;
  queue = queue
    .then(() => sendSplit(channelId, text))
    .catch((err) => phoenix.log.error(`split failed: ${err}`));
  return false;
});
