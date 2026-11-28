// Port of SedEnhanced from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { applySed, parseSed } from "./sed";

const settings = phoenix.settings.define({
  regexByDefault: {
    type: "switch",
    title: "Regex by default",
    description: "Inverts the r flag: without it the pattern is a regex, with it plain text",
    default: false,
  },
});

interface Cached {
  id: string;
  type?: number;
  content?: string;
  author?: { id?: string };
  attachments?: unknown[];
}

const pad = (id: string) => id.padStart(20, "0");
const snowflake = /^\d{1,20}$/;

// Default (0) and reply (19) messages are the ones Discord lets you edit.
const EDITABLE = new Set([0, 19]);

const lastOwnMessage = async (channelId: string, me: string) => {
  const rows = await phoenix.stores.sql<{ v: string }>(
    "SELECT CAST(v AS TEXT) AS v FROM messages WHERE k LIKE ? ORDER BY k DESC LIMIT 50",
    `${pad(channelId)}:%`,
  );
  for (const { v } of rows) {
    try {
      const message = JSON.parse(v) as Cached;
      if (message.author?.id === me && EDITABLE.has(message.type ?? 0)) return message;
    } catch {}
  }
  return undefined;
};

const edit = async (text: string, ctx: Phoenix.UiContext) => {
  const sed = parseSed(text);
  const channelId = ctx.channelId;
  if (!sed || !channelId || !snowflake.test(channelId)) return;

  const me = ctx.currentUserId ?? (await phoenix.discord.me())?.id;
  if (!me) return;
  const target = await lastOwnMessage(channelId, me);
  if (!target || !snowflake.test(target.id)) {
    phoenix.ui.toast("No message of yours to edit here");
    return;
  }

  const content = target.content ?? "";
  const replaced = applySed(content, sed, settings.regexByDefault);
  if (replaced === null) {
    phoenix.ui.toast("Invalid regex");
    return;
  }

  const path = `/channels/${channelId}/messages/${target.id}`;
  // Like Discord's own sed, a message emptied by the edit is deleted, unless it carries files.
  const response = !replaced.trim() && !(target.attachments?.length)
    ? await phoenix.discord.delete(path)
    : replaced !== content
      ? await phoenix.discord.patch(path, { content: replaced })
      : undefined;
  if (response && !response.ok) phoenix.ui.toast(`Could not edit the message (${response.status})`);
};

phoenix.messages.onSend((text, ctx) => {
  if (!parseSed(text)) return;
  void edit(text, ctx).catch((err) => {
    phoenix.log.error("sed edit failed:", err);
    phoenix.ui.toast("Could not edit the message");
  });
  return false;
});
