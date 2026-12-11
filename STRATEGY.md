# Sharp Sniper — strategy notes

## Idea

Pump.fun bonding curves are mostly noise with a fat tail of fast runners. The
bot does not try to predict which coin moons; it buys many small, filtered
launches and mature dips, and cuts every loser fast. The edge, if any, comes
from the filter (few-wallet, low-dev-buy launches; dips with buyers stepping
back in) plus strict exits — not from holding.

## Lanes

### 1. Launch sniper (default stake 0.1 SOL)

A coin may be bought while it is 0–5 slots old if all of these hold:

- real SOL reserve between 0.3 and 30 SOL;
- creator's buys in the create slot ≤ 2.5 SOL;
- 0–2 distinct non-creator buyers seen so far (a launch bundled by many
  wallets is usually the creator's cluster waiting to dump);
- sells by others ≤ 100% of buys; no single non-creator sell larger than
  100% of the real reserve before it;
- creator has not sold;
- recent (10-slot) net flow ≥ 0 and price run-up within 0–10000% of create.

### 2. Dip (default stake 0.05 SOL)

A mature coin (≥ 500 slots old) may be bought when:

- real SOL ≥ 3;
- price is 30–45% below its high of the last 2500 slots;
- at least 3 of the last 6 trades are buys and the last trade is a buy.

## Exits (both lanes)

A position exits whole on the first of:

- take-profit +10% over cost (cost = tokens' cost + tx fees paid);
- stop-loss −15%;
- trailing stop (armed at +1000000% — effectively off by default);
- creator sells while held;
- held ≥ 6 slots;
- stale (no trade for 1,000,000 slots — effectively off).

Sells are valued against the marked reserves minus the 1.25% curve fee and
one tx fee, so exits are decided on realizable value, not mid price.

## Guardrail probes

The competition requires round trips of ≥ 0.01 SOL on ≥ 20 coins and
max drawdown ≤ 50%. When the bot's own fills or coins lag a block-time pace
(25 coins / 240 fills over 4 h), it opens 0.01 SOL probe round trips on
liquid curves and sells them as soon as the buy lands.

## Tuning

Parameters were chosen on the kit's dev window with `tools/sweep.ts`
(mean over 4 failed-tx draws, preferring flat regions over single best
cells). Reference points on the dev window:

| bot | net PnL | fills | coins | max DD |
| --- | --- | --- | --- | --- |
| pilot momentum baseline | −9.39 SOL | 410 | 48 | 95% |
| pilot sniper baseline | −0.49 SOL | 848 | 354 | 5.3% |
| Sharp Sniper (this bot) | −0.30 SOL | 682 | 278 | 3.3% |

The dev window punishes every reasonable bot (even the shipped baselines lose
heavily); this bot was picked for the smallest loss and the smallest drawdown
at the highest coin coverage, not for a positive dev score.

## Determinism

No clock, no randomness, no I/O. Iteration is over insertion-ordered maps fed
by the batch stream, or over sorted mint lists. `grade-local` reproduced the
run byte for byte (L1 regrade).
