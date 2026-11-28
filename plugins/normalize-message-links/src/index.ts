// Port of NormalizeMessageLinks from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

// Phoenix builds its own Copy Message Link text, so links are normalized as they are sent.
const branchLink = /\b(https?:\/\/)(?:canary\.|ptb\.)(discord\.com\/channels\/)/gi;

const normalize = (text: string) => text.replace(branchLink, "$1$2");

phoenix.messages.onSend((text) => {
  if (!/(?:canary|ptb)\.discord\.com/i.test(text)) return;
  const out = normalize(text);
  return out === text ? undefined : out;
});
