# Idea

## Problem shape

- 10 SOL paper capital, max 5 open positions, each buy capped at 1% of the
  coin's real SOL reserve per reply, 2-slot fill latency, ~1.25% curve fees
  per side plus a fixed tx fee per order, ~2% of orders fail.
- Guardrail: round trips of at least 0.01 SOL on at least 20 distinct coins
  and max drawdown <= 50%, or the entry ranks below every entry that meets
  it. Prizes only for net PnL > 0.
- The final window is six fresh hours; the dev kit is a 24-hour sample
  (1/16 of mints). Anything tuned too precisely to the dev window is likely
  overfit, so the design favours simple, robust filters and small size over
  squeezing the dev score. Note the asymmetry this creates: the main tier
  only fires a handful of times per day, so in a six-hour final it cannot
  be relied on for the 20-coin guardrail — the qualifier tier has to carry
  that, and it is sized and scheduled accordingly.

## Design

- **Main tier — early survivors.** Age 2–16 slots, real reserve 1.2–45 SOL,
  creator bought 0.8–3.5 SOL in the create slot and has not sold, 6–40
  distinct non-creator buyers, no single sell over 20% of reserve, price
  +16–30% vs create price, and at least 1.5 SOL of buys with positive net
  flow over the last 10 slots. Stake <= 0.06 SOL (the 1% cap usually binds
  first, which is why raising the stake changed nothing locally).
- **Exits are quick and asymmetric.** -6% stop (net of estimated sell
  fees), half banked at +35%, the rest trailing 18% below its best net
  value, hard exit at +160%, 150-slot max hold, 70-slot stale exit. Launch
  spikes play out in about a minute; holding longer mostly rides the dump.
- **Qualifier tier — guardrail insurance.** From ~30 minutes in, if
  completed plus open round trips are below 26 distinct coins, buy
  0.012 SOL of the most liquid calm curve (reserve >= 20 SOL, age >= 300
  slots, price drift within ±3% over 100 slots, still trading, creator
  never sold), sell a few slots later, and always keep one position slot
  in reserve so a qualifier never crowds out a main entry.
- **No re-entry.** A coin traded once is never bought again; fresh coins
  also serve the distinct-coin guardrail.
- **Determinism.** No clock/environment/randomness/network; candidate ties
  break by mint address, so the two grader executions match byte for byte.
  A refused or failed exit clears the exiting flag so the position is
  retried next batch instead of stranded.

## What local grading showed

Iterating with `grade-local --driver process --worktree` on the dev window
(Docker unavailable on this machine):

| version | net PnL | coins | win rate | max drawdown | guardrails |
|---|---|---|---|---|---|
| v1 (runup >= 12%, dev buy >= 0.7, 4–28 buyers) | -0.00338 SOL | 34 | 11.8% | 0.21% | met |
| runup >= 16%, dev buy >= 1.0 | -0.00128 SOL | 29 | 10.3% | 0.18% | met |
| + 6–40 buyers | +0.00455 SOL | 26 | 15.4% | 0.14% | met |
| + dev buy >= 0.8 (shipped) | **+0.00939 SOL** | 27 | 18.5% | 0.14% | met |

Things that did not help: looser runup cap (+45% max: -0.00403 SOL, more
churn), 8+ buyers (-0.01139 SOL — the crowd filter has a sweet spot),
tighter stops / earlier banking / shorter holds (-0.00442 SOL), longer
holds with a wider trail (+0.00199 SOL), bigger stake (no change — the
1%-of-reserve cap binds). The qualifier tier costs roughly its round-trip
fees; trimming its target from 26 to 23 coins saved only ~0.0004 SOL, so
the margin stays for the six-hour final.

## Alternatives rejected

- **Hold cash / equal weight baselines**: hold-cash scores 0 but fails the
  distinct-coin guardrail and cannot win a prize; equal-weight buys every
  launch including rugs and pays fees on all of it.
- **Sniping at creation**: real reserve starts near 0, so the 1% cap forces
  dust size while rug risk is highest; the 0.01 SOL round-trip bar needs
  reserve >= 1 SOL anyway.
- **Chasing established momentum** (big reserves, large runups): locally
  this bought tops and churned fees; the edge, such as it is, sits in the
  first seconds after a launch proves it has a crowd.
- **Pyramiding / averaging**: the per-reply cap would allow repeat buys,
  but scaling into a coin whose thesis is "spike in the next minute" mostly
  scales the fee drag; kept to one buy per coin.

## How it scores

Ranking is net PnL among guardrail-meeting entries, prizes only above
0 SOL. This bot aims to (a) reliably meet the 20-coin / drawdown guardrail
inside six hours via the qualifier tier, and (b) take only
high-confirmation early-survivor trades at small size, so its PnL
distribution is tight around zero with upside from a few good coins rather
than a wide distribution centred well below zero. The dev window's gains
are concentrated (top 3 coins made most of them), so the final window is
honestly a lottery ticket of the same shape: usually near breakeven,
occasionally a runner pays.
