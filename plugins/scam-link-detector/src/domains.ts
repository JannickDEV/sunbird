// Hosts of links in text: with a scheme, or bare like `example.com/path`.
const LINK = /(?:https?:\/\/)?(?:[^\s/?#<>()[\]{}"'`@:]+(?::[^\s/?#<>@]*)?@)?((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62})(?![a-z0-9-])/gi;

/// Lowercase hosts in `content`, without a leading `www.` and without repeats.
export function hostsIn(content: string): string[] {
  const hosts = new Set<string>();
  for (const match of content.matchAll(LINK)) hosts.add(match[1].toLowerCase().replace(/^www\./, ""));
  return [...hosts];
}

/// The list's lines as a set of hosts, comments and blanks left out.
export function parseList(text: string): Set<string> {
  const set = new Set<string>();
  for (const raw of text.split("\n")) {
    const line = raw.trim().toLowerCase();
    if (line && !line.startsWith("#")) set.add(line.replace(/^www\./, ""));
  }
  return set;
}

/// The listed hosts `host` is, or is under.
export function flagged(host: string, list: Set<string>): string | null {
  for (let at = 0; at !== -1; at = host.indexOf(".", at + 1)) {
    const candidate = at === 0 ? host : host.slice(at + 1);
    // A bare top-level domain like `app` would flag everything under it.
    if (!candidate.includes(".")) break;
    if (list.has(candidate)) return candidate;
  }
  return null;
}
