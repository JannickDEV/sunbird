/// Seconds spent in a voice channel with each user, from voice state changes.
export class Tracker {
  /// The voice channel of every user the client has told about.
  readonly where = new Map<string, string>();
  /// When counting started for each user in your channel.
  readonly starts = new Map<string, number>();
  channel: string | null = null;
  self: string | undefined;

  constructor(readonly totals: Record<string, number>) {}

  /// Applies one voice state. Returns whether a total changed.
  state(user: string, channel: string | null, now: number): boolean {
    const before = this.where.get(user) ?? null;
    if (channel) this.where.set(user, channel);
    else this.where.delete(user);

    if (user === this.self) {
      if (channel === this.channel) return false;
      const changed = this.stop(now);
      if (channel) this.start(channel, now);
      return changed;
    }
    if (!this.channel) return false;
    if (channel === this.channel && before !== this.channel) {
      this.starts.set(user, now);
      return false;
    }
    if (before === this.channel && channel !== this.channel) {
      this.add(user, now);
      this.starts.delete(user);
      return true;
    }
    return false;
  }

  start(channel: string, now: number) {
    this.channel = channel;
    for (const [user, at] of this.where) {
      if (at === channel && user !== this.self) this.starts.set(user, now);
    }
  }

  /// Stops counting. Returns whether a total changed.
  stop(now: number): boolean {
    const changed = this.flush(now);
    this.starts.clear();
    this.channel = null;
    return changed;
  }

  /// Moves counted time into the totals, keeping each user's leftover milliseconds counting.
  flush(now: number): boolean {
    let changed = false;
    for (const user of this.starts.keys()) changed = this.add(user, now) || changed;
    return changed;
  }

  live(user: string, now: number): number {
    const start = this.starts.get(user);
    return (this.totals[user] ?? 0) + (start === undefined ? 0 : Math.floor((now - start) / 1000));
  }

  private add(user: string, now: number): boolean {
    const start = this.starts.get(user);
    if (start === undefined) return false;
    const seconds = Math.floor((now - start) / 1000);
    if (seconds <= 0) return false;
    this.totals[user] = (this.totals[user] ?? 0) + seconds;
    this.starts.set(user, start + seconds * 1000);
    return true;
  }
}

export function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

/// Keeps the `max` users with the most time.
export function prune(totals: Record<string, number>, max: number) {
  const users = Object.keys(totals);
  if (users.length <= max) return;
  users.sort((a, b) => totals[a] - totals[b]);
  for (const user of users.slice(0, users.length - max)) delete totals[user];
}
