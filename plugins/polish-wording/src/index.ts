// Port of PolishWording from Equicord (GPL-3.0-or-later), rewritten for Sunbird.
import { polish } from "./polish";

const settings = phoenix.settings.define({
  blockedWords: {
    type: "text",
    title: "Blocked words",
    description: "Sentences starting with these are not capitalized (comma separated)",
    default: "",
  },
  fixApostrophes: {
    type: "switch",
    title: "Fix apostrophes",
    description: "Puts the apostrophe back into contractions like dont",
    default: true,
  },
  expandContractions: {
    type: "switch",
    title: "Expand contractions",
    description: "Writes don't as do not",
    default: true,
  },
  fixCapitalization: {
    type: "switch",
    title: "Capitalize sentences",
    default: true,
  },
  fixPunctuation: {
    type: "switch",
    title: "End sentences with periods",
    default: true,
  },
  fixPunctuationFrequency: {
    type: "number",
    title: "Period frequency",
    description: "Percent of messages that get periods added, 0 to 100",
    default: 100,
  },
});

// Sed edits (s/a/b), +:emoji: reactions and slash commands are commands, not prose.
const COMMAND = /^(s[/|$#@!]|\+|\/)/;

phoenix.messages.onSend((text) => {
  if (COMMAND.test(text)) return;
  const frequency = Math.min(100, Math.max(0, settings.fixPunctuationFrequency));
  const out = polish(text, {
    blockedWords: settings.blockedWords.split(",").map((word) => word.trim().toLowerCase()).filter(Boolean),
    fixApostrophes: settings.fixApostrophes,
    expandContractions: settings.expandContractions,
    fixCapitalization: settings.fixCapitalization,
    fixPunctuation: settings.fixPunctuation && Math.random() * 100 < frequency,
  });
  return out === text ? undefined : out;
});
