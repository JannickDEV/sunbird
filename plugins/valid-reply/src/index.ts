// Port of ValidReply from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

const { gateway } = phoenix;
const snowflake = /^\d{1,20}$/;

// One lookup per replied-to message at a time, and few at once, so a busy channel full of replies
// to old messages never turns into a burst of requests.
const MAX_PENDING = 3;
const pending = new Set<string>();

/// The replied-to message, null when it was deleted, or undefined when it could not be checked.
const fetchReferenced = async (channelId: string, messageId: string) => {
  const response = await phoenix.discord.get(`/channels/${channelId}/messages?limit=1&around=${messageId}`);
  if (!response.ok) return undefined;
  const found = response.json<Phoenix.Message[]>()?.[0];
  if (!found) return undefined;
  return found.id === messageId ? found : null;
};

/// The reply's missing message, or nothing when the reply carries one or is not a reply.
const missingReference = (message: Phoenix.Message) => {
  const reference = message.message_reference;
  // Forwards (type 1) carry snapshots instead of a referenced message.
  if (!reference?.message_id || (reference.type ?? 0) !== 0 || message.referenced_message !== undefined) return;
  const channelId = reference.channel_id || message.channel_id;
  if (!snowflake.test(channelId) || !snowflake.test(reference.message_id)) return;
  return { channelId, messageId: reference.message_id };
};

const fill = async (message: Phoenix.Message) => {
  const missing = missingReference(message);
  const update = gateway.messageUpdate;
  if (!missing || !update || pending.has(missing.messageId) || pending.size >= MAX_PENDING) return false;
  pending.add(missing.messageId);
  try {
    const referenced = await fetchReferenced(missing.channelId, missing.messageId);
    if (referenced === undefined) return false;
    phoenix.enqueue(update, { ...message, referenced_message: referenced });
    return true;
  } finally {
    pending.delete(missing.messageId);
  }
};

if (gateway.messageCreate) {
  phoenix.on(gateway.messageCreate, (message) => {
    void fill(message).catch((err) => phoenix.log.warn("loading a reply failed:", err));
  });
}

// For replies already in the cache, which arrived before the plugin or through history.
phoenix.ui.addMessageAction({
  label: "Load replied message",
  icon: "message.actions.reply",
  visible: (ctx) => !!ctx.message && !!missingReference(ctx.message),
  onPress(ctx) {
    if (!ctx.message) return;
    void fill(ctx.message)
      .then((done) => phoenix.ui.toast(done ? "Loaded the replied message" : "Could not load the replied message"))
      .catch(() => phoenix.ui.toast("Could not load the replied message"));
  },
});
