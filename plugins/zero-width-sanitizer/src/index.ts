// Port of ZeroWidthSanitizer from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
import { sanitize } from "./sanitize";

const settings = phoenix.settings.define({
  sanitizeOutgoing: { type: "switch", title: "Clean sent messages", default: true },
  sanitizeEdits: { type: "switch", title: "Clean edits", default: true },
  showToastOnDetection: {
    type: "switch",
    title: "Toast on detection",
    description: "Say when invisible characters were removed",
    default: true,
  },
  verboseLogs: { type: "switch", title: "Verbose logs", default: false },
});

const report = (what: string, where: string) => {
  if (settings.verboseLogs) phoenix.log.info(`removed invisible characters from ${where}`);
  if (settings.showToastOnDetection) phoenix.ui.toast(`Invisible characters removed from your ${what}`);
};

phoenix.messages.onSend((text, ctx) => {
  if (!settings.sanitizeOutgoing) return;
  const clean = sanitize(text);
  if (clean === text) return;
  report("message", `a message in ${ctx.channelId ?? "a channel"}`);
  // A message of nothing but invisible characters is left alone rather than sent empty.
  return clean.trim() ? clean : undefined;
});

const editPath = /^\/channels\/\d+\/messages\/(\d+)(?:\?|$)/;
const removeEdit = phoenix.discord.onRequest({ method: "PATCH", pathPrefix: "/channels/", pathIncludes: "/messages/" }, (req) => {
  if (!settings.sanitizeEdits) return;
  const id = editPath.exec(req.path)?.[1];
  const body = req.json<{ content?: unknown }>();
  if (!id || !body || typeof body.content !== "string") return;
  const clean = sanitize(body.content);
  if (clean === body.content || !clean.trim()) return;
  report("edit", `edit ${id}`);
  return { body: { ...body, content: clean } };
});

phoenix.onUnload(removeEdit);
