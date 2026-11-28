// Port of UnsuppressEmbeds from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

const EMBED_SUPPRESSED = 1 << 2;

const suppressed = (m: Phoenix.Message) => ((m.flags ?? 0) & EMBED_SUPPRESSED) !== 0;
const hasEmbeds = (m: Phoenix.Message) =>
  (m.embeds?.length ?? 0) > 0 || (m.message_snapshots ?? []).some((s) => (s.message?.embeds?.length ?? 0) > 0);

async function setSuppressed(ctx: Phoenix.MessageContext, suppress: boolean) {
  const message = ctx.message;
  const channelId = message?.channel_id ?? ctx.channelId;
  if (!message || !channelId) {
    phoenix.ui.toast("Message is not cached");
    return;
  }
  const current = message.flags ?? 0;
  const flags = suppress ? current | EMBED_SUPPRESSED : current & ~EMBED_SUPPRESSED;
  try {
    // Discord only accepts this for your own messages or with Manage Messages, as in the original.
    const res = await phoenix.discord.patch(`/channels/${channelId}/messages/${message.id}`, { flags });
    if (!res.ok) phoenix.ui.toast(res.status === 403 ? "Missing permission to change embeds" : `Failed (${res.status})`);
  } catch (err) {
    phoenix.log.error("flags patch failed:", err);
    phoenix.ui.toast("Could not change embeds");
  }
}

phoenix.ui.addMessageAction({
  label: "Unsuppress Embeds",
  icon: "res://ic_mana_eye_plus",
  visible: (ctx) => !!ctx.message && suppressed(ctx.message),
  onPress: (ctx) => void setSuppressed(ctx, false),
});

phoenix.ui.addMessageAction({
  label: "Suppress Embeds",
  icon: "res://ic_mana_image_spoiler",
  danger: true,
  visible: (ctx) => !!ctx.message && !suppressed(ctx.message) && hasEmbeds(ctx.message),
  onPress: (ctx) => void setSuppressed(ctx, true),
});
