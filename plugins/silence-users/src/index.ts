// Port of SilenceUsers from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

const SNOWFLAKE = /^\d{1,20}$/;

const settings = phoenix.settings.define({
  mutedUserIds: {
    type: "text",
    title: "Users to silence",
    description: "User IDs, separated by commas, spaces or new lines. Their messages still show, without pinging you.",
    default: "",
    multiline: true,
  },
});

// Parsed again only when the setting's text changes, since this runs for every message.
let lastText: string | null = null;
let muted = new Set<string>();
function mutedIds(): Set<string> {
  const text = settings.mutedUserIds;
  if (text !== lastText) {
    lastText = text;
    muted = new Set(text.split(/[\s,]+/).filter((id) => SNOWFLAKE.test(id)));
  }
  return muted;
}

function silence(message: Phoenix.GatewayMessage): void {
  const author = message?.author?.id;
  if (!author || !mutedIds().has(author)) return;
  message.mention_everyone = false;
  message.mention_roles = [];
  message.mentions = [];
}

const { gateway } = phoenix;
phoenix.hook(gateway.messageCreate, { before: silence });
phoenix.hook(gateway.messageUpdate, { before: silence });
