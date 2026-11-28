export interface ChannelRow {
  k: string;
  v: string | null;
}

export interface Target {
  channelId: string;
  messageId: string;
}

// Text, voice (which has a text chat), announcement, the three thread types, and stage.
const MESSAGE_TYPES = new Set([0, 2, 5, 10, 11, 12, 13]);
const ID = /^\d{1,20}$/;

/** An id as Discord writes it. Phoenix's cache keys pad ids with zeros. */
export function unpad(id: string | undefined): string | null {
  if (!id || !ID.test(id)) return null;
  const plain = id.replace(/^0+/, "");
  return plain || null;
}

const field = (json: string, name: string) => new RegExp(`"${name}"\\s*:\\s*"?(\\d+)`).exec(json)?.[1];

/** Newer snowflakes are longer or, at the same length, sort later. */
export function newer(a: string, b: string): boolean {
  return a.length !== b.length ? a.length > b.length : a > b;
}

/**
 * Server channels that can hold messages, with their newest message id. Rows are keyed
 * `guild:channel`, and DMs have a zero guild. A regex reads the JSON because older Android SQLite
 * builds lack `json_extract`, and it is cheaper than parsing every channel.
 */
export function serverChannels(rows: ChannelRow[]): Target[] {
  const out: Target[] = [];
  for (const row of rows) {
    const [guild, channel] = String(row.k).split(":");
    const channelId = unpad(channel);
    if (!unpad(guild) || !channelId || !row.v) continue;
    const type = Number(field(row.v, "type"));
    const messageId = unpad(field(row.v, "last_message_id"));
    if (!MESSAGE_TYPES.has(type) || !messageId) continue;
    out.push({ channelId, messageId });
  }
  return out;
}

/** The last read message per channel from a read state table, if Phoenix keeps one. */
export function readPositions(rows: ChannelRow[]): Map<string, string> {
  const read = new Map<string, string>();
  for (const row of rows) {
    if (!row.v) continue;
    const channelId = unpad(field(row.v, "channel_id") ?? field(row.v, "id") ?? String(row.k).split(":").pop());
    const last = unpad(field(row.v, "last_message_id"));
    if (channelId && last) read.set(channelId, last);
  }
  return read;
}

/**
 * The channels to acknowledge, most recently active first, at most `cap`. Without read positions
 * every channel counts, since acknowledging an already read channel changes nothing.
 */
export function unread(channels: Target[], read: Map<string, string> | null, cap: number): { targets: Target[]; total: number } {
  const all = read && read.size ? channels.filter((c) => {
    const last = read.get(c.channelId);
    return last !== undefined && newer(c.messageId, last);
  }) : channels.slice();
  all.sort((a, b) => (newer(a.messageId, b.messageId) ? -1 : newer(b.messageId, a.messageId) ? 1 : 0));
  return { targets: all.slice(0, cap), total: all.length };
}

export function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
