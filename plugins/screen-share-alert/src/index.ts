// Port of ScreenShareAlert from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
const settings = phoenix.settings.define({
  notifyScreenshare: { type: "switch", title: "Screen shares", description: "When someone starts sharing their screen", default: true },
  notifyCamera: { type: "switch", title: "Cameras", description: "When someone turns on their camera", default: false },
  ignoreSelf: { type: "switch", title: "Ignore yourself", default: true },
  onlyCurrentChannel: {
    type: "switch",
    title: "Only my voice channel",
    description: "Only for people in the voice channel you are in",
    default: true,
  },
  cooldownSeconds: {
    type: "number",
    title: "Cooldown",
    description: "Seconds before the same person can trigger the same alert again",
    default: 30,
  },
  permanent: { type: "switch", title: "Keep alerts", description: "Keep alerts up until you close them", default: false },
});

interface VoiceState {
  user_id?: string;
  guild_id?: string | null;
  channel_id?: string | null;
  self_stream?: boolean;
  self_video?: boolean;
  member?: { nick?: string | null; user?: Phoenix.User };
  user?: Phoenix.User;
}

interface Known {
  channel: string;
  stream: boolean;
  video: boolean;
}

type Alert = "stream" | "video";

const BLURPLE = 0xff5865f2;
const GREEN = 0xff3ba55c;
const STATES_LIMIT = 5000;

const known = new Map<string, Known>();
const lastAlert = new Map<string, number>();
let me: string | null = null;
let myChannel: string | null = null;

phoenix.discord
  .me()
  .then((user) => (me = user?.id ?? me))
  .catch(() => {});

const pad = (id: string) => id.padStart(20, "0");

async function cached(table: "users" | "channels", id: string, path: string): Promise<string | null> {
  try {
    const rows = await phoenix.stores.sql<{ value: unknown }>(
      `SELECT json_extract(CAST(v AS TEXT), '$.${path}') AS value FROM ${table} WHERE k LIKE ? LIMIT 1`,
      `%:${pad(id)}`,
    );
    return typeof rows[0]?.value === "string" && rows[0].value ? rows[0].value : null;
  } catch {
    return null;
  }
}

async function nameOf(state: VoiceState, id: string): Promise<string> {
  const user = state.member?.user ?? state.user;
  const name = state.member?.nick || user?.global_name || user?.username;
  if (name) return name;
  return (await cached("users", id, "global_name")) ?? (await cached("users", id, "username")) ?? "Someone";
}

function cooledDown(id: string, type: Alert): boolean {
  const key = `${id}:${type}`;
  const cooldown = Math.max(0, Number(settings.cooldownSeconds) || 0) * 1000;
  const last = lastAlert.get(key) ?? 0;
  if (cooldown > 0 && Date.now() - last < cooldown) return false;
  lastAlert.set(key, Date.now());
  return true;
}

async function alert(state: VoiceState, id: string, channel: string, type: Alert) {
  if (!cooledDown(id, type)) return;
  const [name, place] = await Promise.all([nameOf(state, id), cached("channels", channel, "name")]);
  const stream = type === "stream";
  phoenix.ui.notify({
    title: stream ? "Screen share started" : "Camera turned on",
    body: `${name} ${stream ? "started sharing their screen" : "turned on their camera"}${place ? ` in ${place}` : ""}.`,
    accent: stream ? BLURPLE : GREEN,
    durationMs: settings.permanent ? 0 : 5000,
  });
}

function remember(id: string, next: Known) {
  known.delete(id);
  known.set(id, next);
  if (known.size > STATES_LIMIT) known.delete(known.keys().next().value!);
}

function seed(states: unknown) {
  if (!Array.isArray(states)) return;
  for (const state of states as VoiceState[]) {
    if (!state?.user_id || !state.channel_id) continue;
    remember(state.user_id, { channel: state.channel_id, stream: !!state.self_stream, video: !!state.self_video });
    if (state.user_id === me) myChannel = state.channel_id;
  }
}

function onVoiceState(state: VoiceState) {
  const id = state?.user_id;
  if (!id) return;
  const channel = state.channel_id ?? null;
  const self = id === me;
  if (self) myChannel = channel;
  const before = known.get(id);
  if (!channel) {
    known.delete(id);
    return;
  }
  const next = { channel, stream: !!state.self_stream, video: !!state.self_video };
  remember(id, next);
  // Without an earlier state (someone already in voice before the plugin started) there is
  // nothing to compare, as in the original.
  if (!before) return;
  if (self && settings.ignoreSelf) return;
  if (settings.onlyCurrentChannel && channel !== myChannel) return;
  const fail = (err: unknown) => phoenix.log.warn(`alert failed: ${err}`);
  if (settings.notifyScreenshare && !before.stream && next.stream) alert(state, id, channel, "stream").catch(fail);
  if (settings.notifyCamera && !before.video && next.video) alert(state, id, channel, "video").catch(fail);
}

const { gateway } = phoenix;
const voiceStateUpdate = gateway.voiceStateUpdate as Phoenix.Sig<VoiceState> | undefined;
if (voiceStateUpdate) phoenix.on(voiceStateUpdate, onVoiceState);
else phoenix.log.warn("this Discord build has no voice state event to watch");

// Guilds arrive with everyone in voice, which gives the first states to compare against.
for (const event of ["guildCreate", "initialGuild"]) {
  const sig = gateway[event] as Phoenix.Sig<{ voice_states?: unknown }> | undefined;
  if (sig) phoenix.on(sig, (guild) => seed(guild?.voice_states));
}

phoenix.onUnload(() => {
  known.clear();
  lastAlert.clear();
});
