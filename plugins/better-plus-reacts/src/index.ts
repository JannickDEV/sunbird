// Port of BetterPlusReacts from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { parsePlusReact, type PlusReact } from "./parse";

const pad = (id: string) => id.padStart(20, "0");
const unpad = (id: string) => id.replace(/^0+/, "");
const snowflake = /^\d{1,20}$/;

/// The id of the `depth`th newest message in the channel, from Phoenix's cache.
const nthLast = async (channelId: string, depth: number) => {
  const rows = await phoenix.stores.sql<{ k: string }>(
    `SELECT k FROM messages WHERE k LIKE ? ORDER BY k DESC LIMIT 1 OFFSET ${depth - 1}`,
    `${pad(channelId)}:%`,
  );
  const key = rows[0]?.k;
  return key ? unpad(key.split(":")[1] ?? "") : undefined;
};

/// A custom emoji named `name` from the servers in the cache, as `name:id`.
const customByName = async (name: string) => {
  const rows = await phoenix.stores.sql<{ e: string | null }>(
    "SELECT json_extract(CAST(v AS TEXT), '$.emojis') AS e FROM guilds",
  );
  for (const { e } of rows) {
    if (!e) continue;
    try {
      const found = (JSON.parse(e) as Phoenix.Emoji[]).find((emoji) => emoji.name === name && emoji.id);
      if (found?.id) return `${name}:${unpad(String(found.id))}`;
    } catch {}
  }
  return undefined;
};

const emojiKey = async (react: PlusReact) => {
  switch (react.kind) {
    case "custom":
      return `${react.name}:${react.id}`;
    case "unicode":
      return react.emoji;
    case "named":
      return customByName(react.name);
  }
};

const react = async (request: PlusReact, channelId: string) => {
  const key = await emojiKey(request);
  if (!key) {
    phoenix.ui.toast("Unknown emoji, pick it from the emoji picker instead");
    return;
  }
  const messageId = await nthLast(channelId, request.depth);
  if (!messageId || !snowflake.test(messageId)) {
    phoenix.ui.toast("No message that far back");
    return;
  }
  const response = await phoenix.discord.put(
    `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(key)}/@me`,
  );
  if (!response.ok) phoenix.ui.toast(`Could not react (${response.status})`);
};

phoenix.messages.onSend((text, ctx) => {
  const request = parsePlusReact(text);
  const channelId = ctx.channelId;
  if (!request || !channelId || !snowflake.test(channelId)) return;
  void react(request, channelId).catch((err) => {
    phoenix.log.error("react failed:", err);
    phoenix.ui.toast("Could not react");
  });
  return false;
});
