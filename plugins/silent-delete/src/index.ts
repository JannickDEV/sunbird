// Port of SilentDelete from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
const SUPPRESS_NOTIFICATIONS = 1 << 12;
const DELETE_ORIGINAL_DELAY = 100;

const settings = phoenix.settings.define({
  replacementText: {
    type: "text",
    title: "Placeholder text",
    description: "Posted and deleted right before the message goes",
    default: "** **",
  },
  deleteDelay: {
    type: "number",
    title: "Placeholder delay",
    description: "Milliseconds before the placeholder is deleted (100 to 500 works well)",
    default: 200,
  },
  suppressNotifications: {
    type: "switch",
    title: "Silent placeholder",
    description: "Post the placeholder without notifications",
    default: true,
  },
  deleteOriginal: {
    type: "switch",
    title: "Delete the message",
    description: "Off only posts and deletes the placeholder, leaving your message in place",
    default: true,
  },
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const busy = new Set<string>();

async function silentDelete(channelId: string, messageId: string): Promise<void> {
  const posted = await phoenix.discord.post(`/channels/${channelId}/messages`, {
    content: settings.replacementText || "** **",
    flags: settings.suppressNotifications ? SUPPRESS_NOTIFICATIONS : 0,
    // Same nonce as the original plugin sends: the id of the message being deleted.
    nonce: messageId,
    tts: false,
  });
  if (!posted.ok) throw new Error(`posting the placeholder failed (${posted.status})`);
  const placeholder = posted.json<{ id?: string }>().id;

  await sleep(Math.min(Math.max(0, settings.deleteDelay || 0), 10_000));
  if (placeholder) {
    const removed = await phoenix.discord.delete(`/channels/${channelId}/messages/${placeholder}`);
    if (!removed.ok) phoenix.log.warn(`deleting the placeholder failed (${removed.status})`);
  }

  if (!settings.deleteOriginal) return;
  await sleep(DELETE_ORIGINAL_DELAY);
  const deleted = await phoenix.discord.delete(`/channels/${channelId}/messages/${messageId}`);
  if (!deleted.ok) throw new Error(`deleting the message failed (${deleted.status})`);
}

const mine = (ctx: Phoenix.MessageContext) =>
  !!ctx.channelId && !!ctx.currentUserId && ctx.message?.author?.id === ctx.currentUserId;

phoenix.ui.addMessageAction({
  label: "Silent Delete",
  icon: "res://ic_mana_trash",
  danger: true,
  visible: mine,
  onPress(ctx) {
    if (!mine(ctx) || busy.has(ctx.messageId)) return;
    busy.add(ctx.messageId);
    silentDelete(ctx.channelId!, ctx.messageId)
      .catch((err) => {
        phoenix.log.error(`silent delete of ${ctx.messageId}: ${err}`);
        phoenix.ui.toast("Silent Delete failed");
      })
      .finally(() => busy.delete(ctx.messageId));
  },
});
