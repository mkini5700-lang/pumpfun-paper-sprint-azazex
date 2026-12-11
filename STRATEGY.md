# Strategy — Pump.fun Paper Sprint bot (azazex competition)

## Protocol
`agent-fun/replay/v2` over stdin/stdout, driven by the kit's SDK shim
(`vendor/makefun-bot.ts`). Capital 10 SOL, max 5 open positions, max buy
1% of a mint's real SOL reserve per batch, max 16 orders per batch, fills
land 2 slots after the decision, fees 95 bps protocol + 30 bps creator +
105,000 lamports per order. No shorts, no leverage. Guardrails: a round
trip of at least 0.01 SOL on at least 20 coins, max drawdown 50%, and net
PnL above 0 SOL to qualify for a prize.

## Entry (once per coin, 4–60 trades, within 2400 slots of creation)
- Peak reached 1.15–2.0x off the creation price (past 2x the rug-crash
  risk dominates), current price pulled back to <= 94% of the peak but
  still >= 1.05x creation.
- The dip must have turned: price >= 2% above its low since the peak,
  and the last two trades are both buys.
- At least 5 distinct non-creator buyers, at least 0.4 SOL bought and
  buys >= 2x sells, creator has not sold, no single buy over 6 SOL
  (whale-driven pumps rug-crash in one trade).
- Size min(0.15 SOL, the harness 1%-of-real-reserve cap) — in practice
  the cap binds near 0.15 SOL on these fresh coins, so a larger size
  changes nothing (verified: a 0.20 SOL probe graded byte-identically);
  5% slippage so a fill that jumped in the 2-slot latency is refused.

## Exits (price ratio vs the fill-time entry price, taken from the fill's
## own implied price quote/token actually paid)
- Take profit +12%, stop loss −4%, trailing stop once up 7% (exit 3%
  below the peak), 300-slot (~2 min) time exit, exit at once when the
  creator sells.

## How this was chosen (dev window: 1,222 coins, 128,058 events — the
## same dev dataset as the bryanphan sprint, dataset sha256 b661ceee…)
- Every variant below was measured on the kit's grader
  (`grade-local --driver process`), same dev window, same harness:
- v1 dip-snipe, TP +10% / SL −5%, size 0.25: **−0.231 SOL** (24 round
  trips, win rate 37.5%). One coin supplied −0.171 SOL of it: it ran to
  4.35x, then a single 24.8 SOL sell crashed it −73% in one trade —
  before any per-batch exit could fill. Lesson: a 1-trade crash cannot
  be exited, only filtered.
- v2 v1 + 2.0x peak cap + 8 buyers + implied entry price: **−0.149 SOL**
  (14 round trips — below the 20 guardrail, win rate 21.4%). Too
  selective; rejected.
- v3 v1 breadth + bounce confirmation (dip turned +2%, last two trades
  buys) + size 0.15 + TP +8% / SL −4%: **+0.0057 SOL** (35 round trips,
  win rate 28.6%). First positive variant.
- v4 v3 + skip coins with a single buy over 2 SOL: **+0.051 SOL** but
  only 9 round trips (win rate 55.6%) — below the guardrail; rejected.
- v5 v3 + single-buy cap loosened to 6 SOL: **+0.0323 SOL** (33 round
  trips, win rate 30.3%).
- v6 v5 + peak must be set on trade 6 or later: **+0.0298 SOL** (38
  round trips) — slightly worse than v5; reverted.
- v7 (final) v5 + TP +12% / trailing 7% / 3%: **+0.0338 SOL** (33 round
  trips, win rate 27.3%, max drawdown 2.32%, fees 0.054 SOL).
- v8 probe: size 0.20 SOL graded byte-identically to v7 (same action
  log) — the 1% reserve cap binds; reverted to 0.15.
- Tuning stopped here: v5/v7 differ by noise (+0.0015 SOL) and the
  final window is fresh data, so chasing dev-window decimals would be
  overfitting.

## Honest note
The dev window is a down market for long-only bots and the final
variant is only barely positive (+0.034 SOL, +0.34% on 10 SOL). The
final window is fresh 6-hour data, so the dev number is not a forecast
— it is the best measured shape among the variants tried, kept because
it is positive while meeting every guardrail (33 qualifying round
trips, 2.3% max drawdown). No win or payout is claimed.
