// Port of SilentEdit from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
const SUPPRESS_NOTIFICATIONS = 1 << 12;
// How long a message stays armed for its next edit after pressing Silent Edit.
const ARMED_MS = 5 * 60 * 1000;

const settings = phoenix.settings.define({
  interceptAllEdits: {
    type: "switch",
    title: "Every edit",
    description: "Make every edit of your own messages silent, not only ones started with Silent Edit",
    default: false,
  },
  deleteOriginalMessage: {
    type: "switch",
    title: "Delete the original",
    description: "Off leaves the old message on Discord, where it shows again after a restart",
    default: true,
  },
  deleteDelay: {
    type: "number",
    title: "Delete delay",
    description: "Milliseconds between sending the new message and deleting the old one",
    default: 500,
  },
  suppressNotifications: {
    type: "switch",
    title: "Silent resend",
    description: "Send the new message without notifications, handy in DMs",
    default: false,
  },
});

interface Armed {
  at: number;
  reference?: Phoenix.MessageReference;
}

const armed = new Map<string, Armed>();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const mine = (ctx: Phoenix.MessageContext) =>
  !!ctx.channelId && !!ctx.currentUserId && ctx.message?.author?.id === ctx.currentUserId;

phoenix.ui.addMessageAction({
  label: "Silent Edit",
  icon: "res://ic_mana_pencil",
  visible: mine,
  onPress(ctx) {
    if (!mine(ctx)) return;
    armed.set(ctx.messageId, { at: Date.now(), reference: ctx.message?.message_reference });
    phoenix.ui.toast("Now edit the message: that edit is sent silently");
  },
});

/** The reply a cached message carries, for edits that were not armed through the menu. */
async function cachedReference(messageId: string): Promise<Phoenix.MessageReference | undefined> {
  try {
    const rows = await phoenix.stores.sql<{ r: string | null }>(
      "SELECT json_extract(CAST(v AS TEXT), '$.message_reference') AS r FROM messages WHERE k LIKE ? LIMIT 1",
      `%:${messageId.padStart(20, "0")}`,
    );
    return rows[0]?.r ? (JSON.parse(rows[0].r) as Phoenix.MessageReference) : undefined;
  } catch {
    return undefined;
  }
}

async function silentEdit(channelId: string, messageId: string, content: string, entry: Armed | undefined) {
  const reference = entry ? entry.reference : await cachedReference(messageId);
  const body: Record<string, unknown> = {
    content,
    flags: settings.suppressNotifications ? SUPPRESS_NOTIFICATIONS : 0,
    nonce: messageId,
    tts: false,
  };
  // Replies stay replies; forwards (type 1) have no text of their own to edit.
  if (reference?.message_id && (reference.type ?? 0) === 0) {
    body.message_reference = {
      channel_id: reference.channel_id ?? channelId,
      message_id: reference.message_id,
      ...(reference.guild_id ? { guild_id: reference.guild_id } : {}),
    };
  }
  const sent = await phoenix.discord.post(`/channels/${channelId}/messages`, body);
  if (!sent.ok) throw new Error(`sending the new message failed (${sent.status})`);
  if (!settings.deleteOriginalMessage) return;
  await sleep(Math.min(Math.max(0, settings.deleteDelay || 0), 10_000));
  const deleted = await phoenix.discord.delete(`/channels/${channelId}/messages/${messageId}`);
  if (!deleted.ok) throw new Error(`deleting the original failed (${deleted.status})`);
}

const editPath = /^\/channels\/(\d+)\/messages\/(\d+)(?:\?|$)/;

const removeEdit = phoenix.discord.onRequest({ method: "PATCH", pathPrefix: "/channels/", pathIncludes: "/messages/" }, (req) => {
  const [, channelId, messageId] = editPath.exec(req.path) ?? [];
  if (!channelId || !messageId) return;
  const entry = armed.get(messageId);
  if (entry && Date.now() - entry.at > ARMED_MS) armed.delete(messageId);
  const live = entry && Date.now() - entry.at <= ARMED_MS;
  if (!live && !settings.interceptAllEdits) return;
  const body = req.json<{ content?: unknown }>();
  // Edits that only touch flags (like removing embeds) or empty the text go through as usual.
  if (typeof body?.content !== "string" || !body.content.trim()) return;
  armed.delete(messageId);
  silentEdit(channelId, messageId, body.content, live ? entry : undefined).catch((err) => {
    phoenix.log.error(`silent edit of ${messageId}: ${err}`);
    phoenix.ui.toast("Silent Edit failed");
  });
  return false;
});

phoenix.onUnload(() => {
  removeEdit();
  armed.clear();
});
