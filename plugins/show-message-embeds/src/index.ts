// Port of ShowMessageEmbeds from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

import { choicesFor, normaliseUrl, type Choice } from "./urls";

const { gateway } = phoenix;

// Changes stay on this device: they go to Phoenix's own message update handler, and a later
// edit of the message from Discord replaces them.
function apply(message: Phoenix.Message, embeds: Phoenix.Embed[]) {
  const guildId = (message as Partial<Phoenix.GatewayMessage>).guild_id;
  phoenix.enqueue(gateway.messageUpdate, {
    id: message.id,
    channel_id: message.channel_id,
    ...(guildId ? { guild_id: guildId } : {}),
    embeds,
  });
}

async function showEmbed(message: Phoenix.Message, url: string) {
  let found: Phoenix.Embed[] = [];
  try {
    const res = await phoenix.discord.post("/unfurler/embed-urls", { urls: [url] });
    if (!res.ok) {
      phoenix.ui.toast(`Failed to get embed (${res.status})`);
      return;
    }
    found = res.json<{ embeds?: Phoenix.Embed[] }>()?.embeds ?? [];
  } catch (err) {
    phoenix.log.error("unfurl failed:", err);
    phoenix.ui.toast("Failed to get embed");
    return;
  }
  if (!found.length) {
    phoenix.ui.toast("No embeds found");
    return;
  }
  const content = message.content ?? "";
  const at = (e: Phoenix.Embed) => (e.url ? content.indexOf(e.url) : -1);
  const embeds = [...(message.embeds ?? []), ...found].sort((a, b) => at(a) - at(b));
  apply(message, embeds);
}

function removeEmbed(message: Phoenix.Message, url: string) {
  const embeds = (message.embeds ?? []).filter((e) => !e.url || normaliseUrl(e.url) !== url);
  apply(message, embeds);
}

const label = (c: Choice) => {
  const short = c.url.replace(/^https?:\/\/(?:www\.)?/, "");
  return `${c.remove ? "Remove" : "Show"} embed: ${short.length > 48 ? `${short.slice(0, 47)}…` : short}`;
};

function run(message: Phoenix.Message, choice: Choice) {
  if (choice.remove) removeEmbed(message, choice.url);
  else void showEmbed(message, choice.url);
}

phoenix.ui.addMessageAction({
  label: "Show or Remove Embed",
  icon: "res://ic_mana_browser_link",
  visible: (ctx) => !!ctx.message && choicesFor(ctx.message).length > 0,
  async onPress(ctx) {
    const message = ctx.message;
    if (!message) {
      phoenix.ui.toast("Message is not cached");
      return;
    }
    const choices = choicesFor(message);
    if (choices.length === 1) {
      run(message, choices[0]);
      return;
    }
    const picked = await phoenix.ui.choose({
      title: "Embeds",
      options: choices.map((c) => ({ label: label(c), icon: c.remove ? "res://ic_mana_image_spoiler" : "res://ic_mana_eye_plus" })),
    });
    if (picked >= 0 && choices[picked]) run(message, choices[picked]);
  },
});
