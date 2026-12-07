/**
 * Hosted tier plans. Prices are proposals, not live offers.
 * Credits = expert reviews. One question that reaches a hosted expert uses one credit.
 */
export interface Plan {
  id: string;
  name: string;
  /** USD cents. */
  priceCents: number;
  mode: "payment" | "subscription";
  credits: number;
  blurb: string;
}

export const PLANS: Plan[] = [
  { id: "review-1", name: "Single review", priceCents: 1900, mode: "payment", credits: 1, blurb: "One expert sign-off on one migration question." },
  { id: "review-5", name: "5-pack", priceCents: 7500, mode: "payment", credits: 5, blurb: "Five reviews. Never expire." },
  { id: "team", name: "Team", priceCents: 24900, mode: "subscription", credits: 20, blurb: "20 reviews a month, shared audit log, priority queue." },
];

/** Share of each review's price paid to the expert who answered. */
export const EXPERT_PAYOUT_SHARE = 0.6;

export function getPlan(id: string): Plan {
  const p = PLANS.find((x) => x.id === id);
  if (!p) throw new Error(`unknown plan "${id}"`);
  return p;
}
