// Port of ScamLinkDetector from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
import { flagged, hostsIn, parseList } from "./domains";

const LIST_URL = "https://raw.githubusercontent.com/Discord-AntiScam/scam-links/main/list.txt";
const REFRESH_MS = 60 * 60 * 1000;
const RETRY_MS = 5 * 60 * 1000;
const RED = 0xfff23f43;

const settings = phoenix.settings.define({
  ignoreBots: { type: "switch", title: "Ignore bots", description: "Skip messages sent by bots", default: true },
  enableDebugLogs: { type: "switch", title: "Debug logs", default: false },
  refresh: { type: "button", title: "Reload the list", onPress: () => void load(true) },
});

let list = new Set<string>();
let loadedAt = 0;
let failedAt = 0;
let loading: Promise<void> | null = null;

const debug = (text: string) => {
  if (settings.enableDebugLogs) phoenix.log.debug(text);
};

function load(manual = false): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    try {
      const res = await phoenix.fetch(LIST_URL);
      if (!res.ok) throw new Error(`status ${res.status}`);
      const next = parseList(res.text());
      if (next.size === 0) throw new Error("empty list");
      list = next;
      loadedAt = Date.now();
      phoenix.log.info(`loaded ${list.size} scam domains`);
      if (manual) phoenix.ui.toast(`Loaded ${list.size} scam domains`);
      // Messages drawn before the list arrived get checked again.
      warning.update?.();
    } catch (err) {
      failedAt = Date.now();
      phoenix.log.warn(`could not load the scam list: ${err}`);
      if (manual) phoenix.ui.toast("Could not load the scam list");
    } finally {
      loading = null;
    }
  })();
  return loading;
}

const stale = () => Date.now() - loadedAt > REFRESH_MS && Date.now() - failedAt > RETRY_MS;

const warning = phoenix.ui.addMessageAccessory({
  render({ message, messageId }) {
    if (stale()) void load();
    const content = message?.content;
    if (!content || list.size === 0) return null;
    if (settings.ignoreBots && message.author?.bot) return null;
    const hits = new Set<string>();
    for (const host of hostsIn(content)) {
      const hit = flagged(host, list);
      if (hit) hits.add(hit);
    }
    if (hits.size === 0) return null;
    debug(`message ${messageId} links to ${[...hits].join(", ")}`);
    return {
      text: `Warning: links to a known scam domain (${[...hits].join(", ")}). Do not open it or log in.`,
      color: RED,
    };
  },
});

void load();
