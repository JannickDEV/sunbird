// Port of NewGuildSettings from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

const SNOWFLAKE = /^\d{1,20}$/;
const APPLIED_KEY = "applied";
const APPLIED_MAX = 500;
// Lets the join finish on Discord's side before its settings change.
const APPLY_DELAY_MS = 1500;

const settings = phoenix.settings.define({
  guild: { type: "switch", title: "Mute the server", default: true },
  messages: {
    type: "select",
    title: "Server notifications",
    options: [
      { value: "3", label: "Server default" },
      { value: "0", label: "All messages" },
      { value: "1", label: "Only @mentions" },
      { value: "2", label: "Nothing" },
    ],
    default: "3",
  },
  everyone: { type: "switch", title: "Suppress @everyone and @here", default: true },
  role: { type: "switch", title: "Suppress all role @mentions", default: true },
  highlights: { type: "switch", title: "Suppress highlights", default: true },
  events: { type: "switch", title: "Mute new events", default: true },
  mobilePush: { type: "switch", title: "Mute mobile push notifications", default: true },
});

const pending = new Set<string>();

function applied(): string[] {
  return phoenix.storage.get<string[]>(APPLIED_KEY) ?? [];
}

async function apply(guildId: string): Promise<void> {
  const body: Record<string, unknown> = {
    muted: settings.guild,
    mobile_push: !settings.mobilePush,
    suppress_everyone: settings.everyone,
    suppress_roles: settings.role,
    mute_scheduled_events: settings.events,
    // 1 turns highlights off, 0 leaves Discord's default.
    notify_highlights: settings.highlights ? 1 : 0,
  };
  if (settings.messages !== "3") body.message_notifications = Number(settings.messages);

  const res = await phoenix.discord.patch(`/users/@me/guilds/${guildId}/settings`, body);
  if (res.ok) phoenix.log.info(`applied new server settings to ${guildId}`);
  else phoenix.log.warn(`could not apply settings to ${guildId} (${res.status})`);
}

/** Applies the settings once per server, and only to one the user just joined from this device. */
function joined(guildId: string | undefined): void {
  if (!guildId || !SNOWFLAKE.test(guildId) || pending.has(guildId)) return;
  const done = applied();
  if (done.includes(guildId)) return;
  pending.add(guildId);
  phoenix.storage.set(APPLIED_KEY, [...done, guildId].slice(-APPLIED_MAX));
  setTimeout(() => {
    void apply(guildId)
      .catch((err) => phoenix.log.warn(`could not apply settings: ${err}`))
      .finally(() => pending.delete(guildId));
  }, APPLY_DELAY_MS);
}

const removers = [
  // Accepting an invite. `new_member` is false when you were already in the server.
  phoenix.discord.onResponse({ method: "POST", pathPrefix: "/invites/" }, (res) => {
    if (res.status < 200 || res.status >= 300 || !/^\/invites\/[^/?]+(?:\?|$)/.test(res.path)) return;
    const invite = res.json<{ new_member?: boolean; guild_id?: string; guild?: { id?: string } }>();
    if (!invite || invite.new_member === false) return;
    joined(invite.guild?.id ?? invite.guild_id);
  }),
  // Joining from server discovery. A lurker only previews the server, so it is left alone.
  phoenix.discord.onResponse({ method: "PUT", pathPrefix: "/guilds/", pathIncludes: "/members/@me" }, (res) => {
    // 204 means you were already a member.
    if ((res.status !== 200 && res.status !== 201) || /lurker=true/.test(res.path)) return;
    joined(/^\/guilds\/(\d+)\/members\/@me(?:\?|$)/.exec(res.path)?.[1]);
  }),
];

phoenix.onUnload(() => {
  for (const remove of removers) remove();
});
