// Port of MessageFetchTimer from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

const isDesktop = phoenix.platform !== "android" && phoenix.platform !== "ios";

const settings = phoenix.settings.define({
  showIcon: {
    type: "switch",
    title: "Show button",
    description: "Show the load time in a message box button",
    default: true,
    onChange: () => sync(),
  },
  showMs: {
    type: "switch",
    title: "Show milliseconds",
    description: "Show the time in milliseconds instead of seconds",
    default: true,
    onChange: () => sync(),
  },
  iconColor: {
    type: "text",
    title: "Icon color",
    description: "Hex color for the button's icon on phones, like #00d166",
    default: "#00d166",
    onChange: () => sync(),
  },
});

interface Timing {
  ms: number;
  at: number;
}

const MAX_CHANNELS = 500;
// The first load of each channel, as in the original: later loads come from Phoenix's cache.
const timings = new Map<string, Timing>();
const pending = new Map<string, number>();
let latest: Timing | null = null;
let button: Phoenix.ButtonRemover | null = null;

const messagesPath = /^\/channels\/(\d+)\/messages(?:\?(.*))?$/;

function channelOf(path: string): string | undefined {
  const match = messagesPath.exec(path);
  // Scrolling up or jumping loads pages around a message, which is not opening the channel.
  if (!match || /(?:^|&)(?:before|after|around)=/.test(match[2] ?? "")) return;
  return match[1];
}

const display = (ms: number) => (settings.showMs ? `${Math.round(ms)}ms` : `${Math.round(ms / 1000) || "<1"}s`);

function ago(at: number): string {
  const minutes = Math.floor((Date.now() - at) / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  const plural = (n: number, unit: string) => `${n} ${unit}${n > 1 ? "s" : ""} ago`;
  if (days > 0) return plural(days, "day");
  if (hours > 0) return plural(hours, "hour");
  if (minutes > 0) return plural(minutes, "minute");
  return "just now";
}

function tint(): number | undefined {
  const hex = /^#?([0-9a-f]{6})$/i.exec(settings.iconColor.trim())?.[1];
  return hex ? (0xff000000 | parseInt(hex, 16)) >>> 0 : undefined;
}

function look() {
  const label = latest ? display(latest.ms) : "Message load time";
  // Desktop draws a tinted composer button as the primary one, which is too loud for a readout.
  return { icon: "res://ic_mana_paper_clock", label, tint: isDesktop ? null : (tint() ?? null) };
}

function sync() {
  if (!settings.showIcon || !latest) {
    button?.();
    button = null;
    return;
  }
  const current = look();
  if (button) {
    button.update(current);
    return;
  }
  button = phoenix.ui.addComposerButton({
    icon: current.icon,
    label: current.label,
    tint: current.tint ?? undefined,
    onPress(ctx) {
      const timing = (ctx.channelId && timings.get(ctx.channelId)) || null;
      if (!timing) {
        phoenix.ui.toast("This channel's messages came from the cache");
        return;
      }
      phoenix.ui.toast(`Messages loaded in ${Math.round(timing.ms)}ms (${ago(timing.at)})`);
    },
  });
}

phoenix.discord.onRequest({ method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" }, (req) => {
  const channel = channelOf(req.path);
  if (!channel || timings.has(channel)) return;
  if (pending.size > 50) pending.clear();
  pending.set(req.path, Date.now());
});

phoenix.discord.onResponse({ method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" }, (res) => {
  const started = pending.get(res.path);
  if (started === undefined) return;
  pending.delete(res.path);
  const channel = channelOf(res.path);
  if (!channel || res.status !== 200 || timings.has(channel)) return;
  latest = { ms: Date.now() - started, at: Date.now() };
  if (timings.size >= MAX_CHANNELS) timings.delete(timings.keys().next().value!);
  timings.set(channel, latest);
  sync();
});
