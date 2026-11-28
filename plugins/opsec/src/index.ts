// Port of OpSec from Illegalcord (GPL-3.0-or-later), rewritten for Sunbird.
import { correct, correctFromContext, customRulesFrom, vocabularyOf } from "./correct";

const settings = phoenix.settings.define({
  enable: { type: "switch", title: "Autocorrect", description: "Correct messages before they are sent", default: true },
  enableEnglish: { type: "switch", title: "English corrections", default: true },
  enableItalian: { type: "switch", title: "Italian corrections", default: true },
  fixItalianAccents: { type: "switch", title: "Italian accents", description: "Fix common missing Italian accents", default: true },
  fixContractions: { type: "switch", title: "Contractions", description: "Fix missing apostrophes, like dont to don't", default: true },
  fixSpelling: { type: "switch", title: "Spelling", description: "Fix common spelling mistakes", default: true },
  expandSlang: { type: "switch", title: "Expand slang", description: "Write out chat slang, like idk", default: true },
  fixSpaces: { type: "switch", title: "Spaces", description: "Collapse extra spaces", default: true },
  fixPunctuation: { type: "switch", title: "Punctuation", description: "Collapse repeated punctuation", default: true },
  fixCapitalization: { type: "switch", title: "Capitalization", description: "Capitalize sentence starts", default: true },
  addPeriod: { type: "switch", title: "Final period", description: "End plain sentences with a period", default: true },
  contextualCorrection: {
    type: "switch",
    title: "Reply context",
    description: "Fix words one typo away from a word in the message you reply to",
    default: true,
  },
  customReplacements: {
    type: "text",
    title: "Custom replacements",
    description: "One word=replacement per line",
    multiline: true,
    default: "",
  },
});

phoenix.messages.onSend((text) => {
  if (!settings.enable) return;
  const fixed = correct(text, settings, customRulesFrom(settings.customReplacements));
  return fixed !== text && fixed.trim() ? fixed : undefined;
});

/* Reply context: the words of recently seen messages, since a send does not say what it replies to
   until its request goes out. */

const SEEN_LIMIT = 2000;
const seen = new Map<string, string>();

const remember = (message: { id?: unknown; content?: unknown } | null | undefined) => {
  if (!settings.contextualCorrection || typeof message?.id !== "string" || typeof message.content !== "string") return;
  seen.delete(message.id);
  seen.set(message.id, message.content);
  if (seen.size > SEEN_LIMIT) seen.delete(seen.keys().next().value!);
};

phoenix.on(phoenix.gateway.messageCreate, remember);
phoenix.on(phoenix.gateway.messageUpdate, remember);

const historyPath = /^\/channels\/\d+\/messages(?:\?|$)/;
const removers: Phoenix.Remover[] = [
  phoenix.discord.onResponse({ method: "GET", pathPrefix: "/channels/", pathSuffix: "/messages" }, (res) => {
    if (!settings.contextualCorrection || res.status !== 200 || !historyPath.test(res.path)) return;
    const page = res.json<Phoenix.Message[]>();
    if (Array.isArray(page)) for (const message of page) remember(message);
  }),
  phoenix.discord.onRequest({ method: "POST", pathPrefix: "/channels/", pathSuffix: "/messages" }, (req) => {
    if (!settings.enable || !settings.contextualCorrection || !historyPath.test(req.path)) return;
    const body = req.json<{ content?: unknown; message_reference?: Phoenix.MessageReference }>();
    const target = body?.message_reference?.message_id;
    // Forwards carry a reference too, with type 1 and no text of their own.
    if (!body || !target || (body.message_reference?.type ?? 0) !== 0 || typeof body.content !== "string") return;
    const replied = seen.get(target);
    if (!replied) return;
    const fixed = correctFromContext(body.content, vocabularyOf(replied));
    if (fixed !== body.content) return { body: { ...body, content: fixed } };
  }),
];

phoenix.onUnload(() => {
  for (const remove of removers) remove();
  seen.clear();
});
