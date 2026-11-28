// Port of IllegalcordAnnouncements from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.

const TELEGRAM_URL = "https://t.me/Illegalcord";
const GITHUB_URL = "https://github.com/ImHisako/Illegalcord";
const DISMISSED = "dismissed";

// Settings can't be written from a plugin, so "Do not show again" is kept in storage and
// cleared when the startup switch is turned back on.
const settings = phoenix.settings.define({
  showStartupModal: {
    type: "switch",
    title: "Show on startup",
    description: "Show the Illegalcord announcements popup when Discord starts",
    default: false,
    onChange: (on) => on && phoenix.storage.delete(DISMISSED),
  },
  open: { type: "button", title: "Open popup", onPress: () => void show() },
});

// Without http, links off Discord can't be opened, so they are copied instead.
function copy(url: string) {
  phoenix.ui.copy(url);
  phoenix.ui.toast(`Copied ${url}`);
}

async function show() {
  const picked = await phoenix.ui.choose({
    title: "Illegalcord Updates",
    message:
      "Join the Telegram for updates, announcements, issue notices, and a direct place to contact the " +
      "Illegalcord maintainer. Star the GitHub repository if Illegalcord is useful to you.",
    options: ["Copy Telegram link", "Copy GitHub link", "Do not show again"],
  });
  if (picked === 0) copy(TELEGRAM_URL);
  else if (picked === 1) copy(GITHUB_URL);
  else if (picked === 2) phoenix.storage.set(DISMISSED, true);
}

// The original waited for the gateway connection; a short delay lets Phoenix's first screen settle.
if (settings.showStartupModal && !phoenix.storage.get(DISMISSED)) {
  setTimeout(() => void show(), 5000);
}
