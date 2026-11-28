/// Vote counts of one poll, kept current from vote events.
export interface Tally {
  counts: Map<number, number>;
  /// Answers you voted for.
  mine: Set<number>;
}

export const tallyOf = (poll: Phoenix.Poll): Tally => {
  const counts = new Map<number, number>(poll.answers.map((a) => [a.answer_id, 0]));
  const mine = new Set<number>();
  for (const c of poll.results?.answer_counts ?? []) {
    counts.set(c.id, Math.max(0, Number(c.count) || 0));
    if (c.me_voted) mine.add(c.id);
  }
  return { counts, mine };
};

export const vote = (tally: Tally, answer: number, delta: 1 | -1, self: boolean) => {
  tally.counts.set(answer, Math.max(0, (tally.counts.get(answer) ?? 0) + delta));
  if (!self) return;
  if (delta > 0) tally.mine.add(answer);
  else tally.mine.delete(answer);
};

const answerText = (a: Phoenix.PollAnswer) => {
  const emoji = a.poll_media.emoji;
  const mark = emoji ? (emoji.id ? `:${emoji.name ?? "emoji"}:` : emoji.name ?? "") : "";
  return [mark, a.poll_media.text ?? ""].filter(Boolean).join(" ") || `Answer ${a.answer_id}`;
};

/// One line per answer, like `Yes: 7 votes (58%)`, under a total.
export function describe(poll: Phoenix.Poll, tally: Tally): string {
  const total = [...tally.counts.values()].reduce((a, b) => a + b, 0);
  const lines = poll.answers.map((a) => {
    const count = tally.counts.get(a.answer_id) ?? 0;
    const percent = total ? Math.round((count / total) * 100) : 0;
    return `${answerText(a)}: ${count} vote${count === 1 ? "" : "s"} (${percent}%)`;
  });
  return [`Results so far, ${total} vote${total === 1 ? "" : "s"}`, ...lines].join("\n");
}

/// Discord shows results itself once the poll has ended or you voted.
export const isOpen = (poll: Phoenix.Poll, now: number) =>
  !poll.results?.is_finalized && (!poll.expiry || Date.parse(poll.expiry) > now);
