// Unfurling returns some embeds under a different URL than the one asked for (youtu.be gives
// youtube.com, x.com gives twitter.com), so links are compared in that form.
const youtube =
  /(https?:\/\/)?(?:m\.|www\.)?(youtu\.be|youtube\.com)\/(embed\/|v\/|watch\?v=|watch\?.+&v=|shorts\/)?((\w|-){11})(?:\S+)?/;
const xDotCom = /(https?:\/\/(?:www\.)?)x\.com(\/.*)?/;
const tiktok = /(https?:\/\/(?:www\.)?)tiktok\.com(\/.*)?/;

function queryParam(url: string, name: string): string | undefined {
  const query = url.split("#")[0].split("?").slice(1).join("?");
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    const key = eq === -1 ? part : part.slice(0, eq);
    if (key === name) return eq === -1 ? "" : part.slice(eq + 1);
  }
}

function startSeconds(param: string | undefined): number {
  if (!param || !/^(?:(\d+h)?(\d+m)?(\d+s)?(\d+)?)?$/.test(param)) return 0;
  let start = 0;
  const hours = param.match(/(\d+)h/);
  const minutes = param.match(/(\d+)m/);
  const seconds = param.match(/(\d+)s/);
  const bare = param.match(/(\d+)$/);
  if (hours) start += parseInt(hours[1]) * 3600;
  if (minutes) start += parseInt(minutes[1]) * 60;
  if (seconds) start += parseInt(seconds[1]);
  if (bare) start += parseInt(bare[1]);
  return start;
}

export function normaliseUrl(url: string): string {
  if (youtube.test(url)) {
    const start = startSeconds(queryParam(url, "start") || queryParam(url, "t"));
    url = url.replace(youtube, `https://www.youtube.com/watch?v=$4${start ? `&start=${start}` : ""}`);
  }
  if (xDotCom.test(url)) url = url.replace(xDotCom, (_, prefix, rest) => `${prefix}twitter.com${rest ?? ""}`);
  if (tiktok.test(url) && queryParam(url, "enable_tiktok_webview") === undefined) {
    const [base, ...query] = url.split("?");
    const search = query.join("?");
    url = `${base}?${search ? `${search}&` : ""}enable_tiktok_webview=true`;
  }
  return url;
}

export const linksIn = (content: string | undefined) => content?.match(/https?:\/\/[^\s<>]+/g) ?? [];

export interface Choice {
  url: string;
  remove: boolean;
}

/// The links a message could show an embed for, then those with an embed the user can hide.
export function choicesFor(message: Pick<Phoenix.Message, "content" | "embeds" | "attachments">): Choice[] {
  const embeds = message.embeds ?? [];
  const embedded = (url: string) =>
    embeds.some((e) => e?.url === url) || (message.attachments ?? []).some((a) => a?.url === url);
  const seen = new Set<string>();
  const choices: Choice[] = [];
  for (const raw of linksIn(message.content)) {
    const url = normaliseUrl(raw);
    if (seen.has(url)) continue;
    seen.add(url);
    choices.push({ url, remove: embedded(url) || embedded(raw) });
  }
  return choices;
}
