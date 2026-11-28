// Port of WriteUpperCase from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { capitalizeSentences, parseBlocked } from "./casing";

const settings = phoenix.settings.define({
  blockedWords: {
    type: "text",
    title: "Blocked words",
    description: "Sentences starting with these stay as typed (comma separated)",
    default: "http, https, ok",
  },
});

// Sed edits (s/a/b) and +:emoji: reactions are commands, not sentences.
const COMMAND = /^(s[/|$#@!]|\+)/;

phoenix.messages.onSend((text) => {
  if (COMMAND.test(text)) return;
  const out = capitalizeSentences(text, parseBlocked(settings.blockedWords));
  return out === text ? undefined : out;
});
