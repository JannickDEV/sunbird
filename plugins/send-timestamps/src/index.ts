// Port of SendTimestamps from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

import { FORMATS, parseArgs, replaceShortcuts, timestamp } from "./time";

const settings = phoenix.settings.define({
  replaceMessageContents: {
    type: "switch",
    title: "Replace times in messages",
    description: "Send `HH:MM` (with the backticks), like `17:59` or `3:51 PM`, as a timestamp for the next time the clock shows it",
    default: true,
  },
});

phoenix.messages.onSend((text) => {
  if (!settings.replaceMessageContents || !text.includes("`")) return;
  const replaced = replaceShortcuts(text, new Date());
  return replaced === text ? undefined : replaced;
});

const HELP = [
  "Usage: /timestamp <when> [format]",
  "When: now, 17:30, 5:30 PM, 2026-12-01, 2026-12-01 18:30, in 2h30m, +90m, or Unix seconds.",
  `Format: ${FORMATS.join(" ")} (f by default, R is relative).`,
].join("\n");

phoenix.commands.register({
  name: "timestamp",
  description: "Send a Discord timestamp, like /timestamp 18:30 R",
  execute(args, ctx) {
    const parsed = parseArgs(args, new Date());
    if (!parsed) {
      ctx.reply(HELP);
      return;
    }
    return timestamp(parsed.unix, parsed.format);
  },
});
