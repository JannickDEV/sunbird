// Port of BetterSessions from Vencord (GPL-3.0-or-later), rewritten for Sunbird.

interface Session {
  id_hash: string;
  approx_last_used_time?: string;
  client_info?: { os?: string; platform?: string; location?: string };
}

interface Saved {
  name: string;
  isNew: boolean;
}

// More than anyone has logged in at once: keeps storage bounded if Discord ever lists a lot.
const SAVED_MAX = 200;
// Phoenix's API rejects plugin requests until the app has made one of its own after starting.
const STARTUP_RETRIES_MS = [0, 5_000, 15_000, 30_000, 60_000];
const MIN_INTERVAL_MINUTES = 5;

let me: string | null = null;
let sessions: Session[] = [];
let saved: Record<string, Saved> | null = null;
let timer: number | undefined;
let page: Phoenix.PageHandle | null = null;

const two = (n: number) => String(n).padStart(2, "0");

function when(iso: string | undefined): string {
  const date = new Date(iso ?? "");
  if (Number.isNaN(date.getTime())) return "unknown";
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

const defaultName = (s: Session) => `${s.client_info?.os ?? "Unknown"} · ${s.client_info?.platform ?? "Unknown"}`;

function nameOf(s: Session): string {
  const custom = saved?.[s.id_hash]?.name;
  return custom ? custom : defaultName(s);
}

function details(s: Session): string {
  const lines = [defaultName(s)];
  if (s.client_info?.location) lines.push(s.client_info.location);
  lines.push(`Last used ${when(s.approx_last_used_time)}`);
  return lines.join("\n");
}

function save(): void {
  if (!me || !saved) return;
  const entries = Object.entries(saved);
  if (entries.length > SAVED_MAX) saved = Object.fromEntries(entries.slice(-SAVED_MAX));
  phoenix.storage.set(`sessions:${me}`, saved);
}

async function fetchSessions(): Promise<Session[] | null> {
  const res = await phoenix.discord.get("/auth/sessions");
  if (!res.ok) {
    phoenix.log.warn(`could not list sessions (${res.status})`);
    return null;
  }
  const list = res.json<{ user_sessions?: Session[] }>().user_sessions;
  return Array.isArray(list) ? list.filter((s) => typeof s?.id_hash === "string") : null;
}

let inFlight: Promise<boolean> | null = null;

// One check at a time, so a slow startup retry and a timer cannot both report the same login.
function check(): Promise<boolean> {
  inFlight ??= runCheck().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

async function runCheck(): Promise<boolean> {
  const user = await phoenix.discord.me();
  if (!user) return false;
  if (user.id !== me) {
    me = user.id;
    saved = null;
  }
  const list = await fetchSessions();
  if (!list) return false;
  sessions = list;

  const stored = phoenix.storage.get<Record<string, Saved>>(`sessions:${me}`);
  // The first run only learns what is there: every existing device would look new otherwise.
  const firstRun = stored === undefined;
  saved = saved ?? stored ?? {};
  for (const s of list) {
    if (saved[s.id_hash]) continue;
    saved[s.id_hash] = { name: "", isNew: !firstRun };
    if (firstRun) continue;
    phoenix.ui.notify({
      title: "New login",
      body: `${defaultName(s)}${s.client_info?.location ? ` · ${s.client_info.location}` : ""}`,
      durationMs: 0,
      onPress: openList,
    });
  }
  if (list.length) {
    const live = new Set(list.map((s) => s.id_hash));
    for (const hash of Object.keys(saved)) if (!live.has(hash)) delete saved[hash];
  }
  save();
  settings = defineSettings();
  return true;
}

async function logOut(s: Session): Promise<void> {
  const name = nameOf(s);
  const picked = await phoenix.ui.choose({
    title: "Log out this device?",
    message: `${name}\n${details(s)}\n\nIf this is the device you are using now, you are logged out here too.`,
    options: [{ label: "Log out", danger: true }, "Cancel"],
  });
  if (picked !== 0) return;
  const res = await phoenix.discord.post("/auth/sessions/logout", { session_id_hashes: [s.id_hash] });
  if (!res.ok) {
    // Discord can ask for a password or 2FA code here, which only its own Devices page can collect.
    phoenix.ui.toast(`Discord refused (${res.status}). Log it out from Discord's Devices settings.`);
    return;
  }
  phoenix.ui.toast(`Logged out ${name}`);
  page?.close();
  page = null;
  await check().catch(() => false);
}

function openList(): void {
  void (async () => {
    if (!(await check().catch(() => false)) && !sessions.length) {
      phoenix.ui.toast("Could not load your devices");
      return;
    }
    const sections: Phoenix.PageSection[] = [];
    for (const s of sessions) {
      const isNew = saved?.[s.id_hash]?.isNew === true;
      sections.push({ type: "text", title: `${nameOf(s)}${isNew ? " (new)" : ""}`, text: details(s) });
      sections.push({ type: "buttons", buttons: [{ label: "Log out", danger: true, onPress: () => void logOut(s) }] });
    }
    if (!sections.length) sections.push({ type: "text", text: "No devices listed." });
    page?.close();
    page = phoenix.ui.openPage({ title: `Devices (${sessions.length})`, sections });
    markSeen();
  })().catch((err) => phoenix.log.warn(`could not open the list: ${err}`));
}

function markSeen(): void {
  if (!saved) return;
  let changed = false;
  for (const entry of Object.values(saved)) {
    if (entry.isNew) {
      entry.isNew = false;
      changed = true;
    }
  }
  if (!changed) return;
  save();
  settings = defineSettings();
}

function restartTimer(): void {
  if (timer !== undefined) clearInterval(timer);
  timer = undefined;
  if (!settings.backgroundCheck) return;
  const minutes = Math.max(MIN_INTERVAL_MINUTES, Math.round(settings.checkInterval) || 20);
  timer = setInterval(() => void check().catch(() => false), minutes * 60_000);
}

function defineSettings() {
  const schema: Record<string, Phoenix.SettingSpec> = {
    backgroundCheck: {
      type: "switch",
      title: "Check in the background",
      description: "Look for new logins every few minutes and notify you, not only when Discord starts",
      default: false,
      onChange: () => restartTimer(),
    },
    checkInterval: {
      type: "number",
      title: "Check interval",
      description: `Minutes between background checks (at least ${MIN_INTERVAL_MINUTES})`,
      default: 20,
      onChange: () => restartTimer(),
    },
    open: {
      type: "button",
      title: sessions.length ? `Devices (${sessions.length})` : "Devices",
      description: "Open the list, with exact times and a log out button for each. Rename them below.",
      onPress: openList,
    },
  };
  for (const s of sessions) {
    const isNew = saved?.[s.id_hash]?.isNew === true;
    schema[`name-${s.id_hash}`] = {
      type: "text",
      title: `${defaultName(s)}${isNew ? " (new)" : ""}`,
      description: `Custom name. ${s.client_info?.location ?? ""} · last used ${when(s.approx_last_used_time)}`,
      default: saved?.[s.id_hash]?.name ?? "",
      onChange(value) {
        if (!saved) return;
        saved[s.id_hash] = { name: value.trim(), isNew: false };
        save();
      },
    };
  }
  return phoenix.settings.define(schema) as Phoenix.SettingValues<Record<string, Phoenix.SettingSpec>> & {
    backgroundCheck: boolean;
    checkInterval: number;
  };
}

let settings = defineSettings();

phoenix.commands.register({
  name: "sessions",
  description: "List your logged-in devices",
  execute() {
    openList();
  },
});

// The first attempt that reaches Discord wins; later ones are skipped.
let started = false;
for (const delay of STARTUP_RETRIES_MS) {
  setTimeout(() => {
    if (started) return;
    void check()
      .then((ok) => {
        if (ok) started = true;
      })
      .catch(() => {});
  }, delay);
}
restartTimer();

phoenix.onUnload(() => {
  if (timer !== undefined) clearInterval(timer);
  page?.close();
});
