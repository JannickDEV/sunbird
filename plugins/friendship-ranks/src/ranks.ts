export interface Rank {
  title: string;
  description: string;
  days: number;
  icon: string;
}

const ICONS = "https://equicord.org/assets/plugins/friendshipRanks/";
const RANKS: Rank[] = [
  { title: "Sprout", description: "Your friendship is just starting", days: 0, icon: `${ICONS}sprout.png` },
  { title: "Blooming", description: "Your friendship is getting there! (1 Month)", days: 30, icon: `${ICONS}blooming.png` },
  {
    title: "Burning",
    description: "Your friendship has reached terminal velocity (3 Months)",
    days: 90,
    icon: `${ICONS}burning.png`,
  },
  { title: "Fighter", description: "Your friendship is strong (6 Months)", days: 182.5, icon: `${ICONS}fighter.png` },
  {
    title: "Star",
    description: "Your friendship has been going on for a WHILE (1 Year)",
    days: 365,
    icon: `${ICONS}star.png`,
  },
  {
    title: "Royal",
    description: "Your friendship has gone through thick and thin- a whole 2 years!",
    days: 730,
    icon: `${ICONS}royal.png`,
  },
  { title: "Besties", description: "How do you even manage this??? (5 Years)", days: 1826.25, icon: `${ICONS}besties.png` },
];

const DAY = 86_400_000;

/// The highest rank the friendship has reached. Day boundaries count toward the new rank.
export function rankFor(since: number, now = Date.now()): Rank | undefined {
  if (!Number.isFinite(since)) return;
  const days = Math.floor((now - since) / DAY);
  let found: Rank | undefined;
  for (const rank of RANKS) if (days >= rank.days) found = rank;
  return found;
}
