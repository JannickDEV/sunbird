// Port of BetterPollDetails from Equicord (GPL-3.0-or-later), rewritten for Sunbird.

import { type Tally, describe, isOpen, tallyOf, vote } from "./poll";

interface Known {
  poll: Phoenix.Poll;
  tally: Tally;
}

interface VoteEvent {
  user_id?: string;
  message_id?: string;
  answer_id?: number;
}

const MAX_POLLS = 500;

const sql = phoenix.stores.sql.bind(phoenix.stores);
const pad = (id: string) => id.padStart(20, "0");

const settings = phoenix.settings.define({
  afterVoting: {
    type: "switch",
    title: "Keep showing after I vote",
    description: "Discord shows the results itself once you voted",
    default: false,
    onChange: () => accessory.update?.(),
  },
});

const polls = new Map<string, Known>();
let selfId: string | undefined;

sql<{ v: string }>("SELECT CAST(v AS TEXT) AS v FROM meta WHERE k = 'me' LIMIT 1")
  .then((rows) => {
    if (rows[0]) selfId = JSON.parse(rows[0].v)?.id;
  })
  .catch(() => {});

const remember = (id: string, poll: Phoenix.Poll) => {
  const known = { poll, tally: tallyOf(poll) };
  polls.delete(id);
  polls.set(id, known);
  if (polls.size > MAX_POLLS) polls.delete(polls.keys().next().value!);
  return known;
};

const isPoll = (poll: unknown): poll is Phoenix.Poll =>
  typeof poll === "object" && poll !== null && Array.isArray((poll as Phoenix.Poll).answers);

const fromMessage = (message: Phoenix.GatewayMessage) => {
  if (!message?.id || !isPoll(message.poll)) return;
  remember(message.id, message.poll);
  accessory.update?.(message.id);
};

/// The poll on message `id`, from what was seen, the context, or Phoenix's cache.
async function pollOf(ctx: Phoenix.MessageContext): Promise<Known | undefined> {
  const known = polls.get(ctx.messageId);
  if (known) return known;
  let poll: unknown = ctx.message?.poll;
  if (!ctx.message) {
    // Desktop passes no message, so it comes from the cache.
    const rows = await sql<{ p: string | null }>(
      "SELECT json_extract(CAST(v AS TEXT), '$.poll') AS p FROM messages WHERE k LIKE ? LIMIT 1",
      `%:${pad(ctx.messageId)}`,
    );
    try {
      poll = rows[0]?.p ? JSON.parse(rows[0].p) : undefined;
    } catch {}
  }
  return isPoll(poll) ? remember(ctx.messageId, poll) : undefined;
}

const accessory = phoenix.ui.addMessageAccessory({
  async render(ctx) {
    const known = await pollOf(ctx);
    if (!known || !isOpen(known.poll, Date.now())) return null;
    if (known.tally.mine.size && !settings.afterVoting) return null;
    return describe(known.poll, known.tally);
  },
});

phoenix.on(phoenix.gateway.messageCreate, fromMessage);
// Discord sends the final counts as an update when the poll ends.
phoenix.on(phoenix.gateway.messageUpdate, fromMessage);

const onVote = (sig: Phoenix.Sig<unknown> | undefined, delta: 1 | -1) => {
  if (!sig) return;
  phoenix.on(sig, (payload) => {
    const event = payload as VoteEvent;
    const known = event?.message_id ? polls.get(event.message_id) : undefined;
    if (!known || typeof event.answer_id !== "number") return;
    vote(known.tally, event.answer_id, delta, !!selfId && event.user_id === selfId);
    accessory.update?.(event.message_id);
  });
};
onVote(phoenix.gateway.messagePollVoteAdd, 1);
onVote(phoenix.gateway.messagePollVoteRemove, -1);
