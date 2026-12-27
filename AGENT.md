# AGENT.md — Harborlight Odds

Entry for make.fun `predicted-predictions-week-01`: a live paper-trading
prediction-market bot on predicted.gg, scored by annualized
MPPM(gamma = 10) over the window 2026-12-26T23:47Z to 2027-01-02T23:47Z.

## Invariants

- The sandbox entrypoint `main.ts` runs offline with no secrets and only
  copies `PREDICTED.json` from the repository root to `/output`,
  byte-identical across runs. Nothing else it could write is scored.
- `PREDICTED.json` binds the fresh predicted.gg agent `harborlight-odds`
  (created after the opening, zero prior fills, custom name and avatar)
  via one resting BTC-USD limit buy at $1 carrying the deterministic
  `mf1:<40-char base32>` nonce. It never fills, so out-of-class fills
  stay at zero.
- Every live race order is `asset_class: "prediction"`, paid in full in
  cash (no margin or leverage), and tagged `mf1.<commit8>.<n>` where
  commit8 is the submitted commit. At least 80% of accepted orders must
  keep that tag and at least 10 fills must land inside the window.
- The agent key lives outside the repository and is passed by environment
  (`CT_API_KEY` or `CT_API_KEY_FILE`). Never commit it, print it, or put
  it in a scheduled job body.
- Do not change code or the commit after race orders start: the tag share
  is measured against the submitted commit8. A code change means a new
  submission and fresh tags from that point on.

## Strategy in one paragraph

Gamma 10 punishes variance hard, so the bot holds roughly a dozen
near-certain contracts (ask about 0.90–0.985, up to 0.992 when resolving
inside the window on a tight spread), each 0.5–0.8% of equity, total
exposure capped near 12%, one position per event, keyword-cluster caps
for correlated themes, exits below 0.85 or at/above 0.995, and the rest
in cash. Prices come from Polymarket's public Gamma API; predicted.gg
serves account, positions, instruments, and order entry only.

## Running

One tick per invocation, scheduled every two hours until the deadline:

```sh
RACE_COMMIT8=<commit8> CT_API_KEY_FILE=<path> node node/bot.mjs
```

`DRY_RUN=1` prints the plan without placing orders. State (order counter,
last summary) persists outside the repository in `BOT_STATE_FILE`.
