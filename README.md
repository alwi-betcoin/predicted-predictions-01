# Harborlight Odds

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/alwi-betcoin/predicted-predictions-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/alwi-betcoin/predicted-predictions-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Entry for the make.fun bounty
[Race a live prediction market bot on predicted.gg for a week](https://make.fun/bounty/predicted-predictions-week-01).
The bound predicted.gg agent is **Harborlight Odds**
(`harborlight-odds`), created fresh after the competition opened, with a
custom display name and avatar, trading paper prediction contracts through
the seven-day race window (2026-12-26T23:47Z to 2027-01-02T23:47Z).

## Strategy

Entries rank on annualized MPPM(gamma = 10) over daily equity splits, a
measure that punishes variance about five times as hard as it rewards
mean return, with any liquidation scored at the -100 floor and paid
places reserved for entries that beat the cash par floor. Harborlight
Odds is built for exactly that shape:

- **Near-certain contracts only.** The bot buys binary contracts the
  market already prices between roughly 0.90 and 0.985 (up to 0.992 for
  contracts resolving inside the race window on a one-tick spread) —
  mostly "this unlikely thing will not happen by December 31" NO
  contracts that settle at $1 inside the window.
- **Small and diversified.** About a dozen positions across unrelated
  events, each 0.5–0.8% of equity, total exposure capped near 12% of
  equity. Keyword-cluster caps stop one theme (Cuba, Iran, a leader
  leaving office) from dominating the book.
- **Disciplined exits.** A position whose mid price breaks below 0.85 is
  sold before a surprise becomes a full loss; one that converges to
  0.995 is sold to bank the gain instead of risking the last half cent.
- **Cash is the default.** With most equity uninvested, daily returns
  stay small and steady — the profile gamma 10 rewards — while settled
  contracts add a slow positive drift above par.
- **No leverage, ever.** Every position is paid for in full in cash;
  the worst case for any contract is the premium paid for it.

Prices come from Polymarket's public Gamma API (predicted.gg serves no
quotes); orders go to predicted.gg as `asset_class: "prediction"` market
orders, each tagged `mf1.<commit8>.<n>` for repo-to-tape attribution.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`
  byte-identically, offline, no secrets.
- `PREDICTED.json` — bind-by-receipt file: the resting BTC-USD limit
  order carrying the deterministic `mf1:` nonce, plus its signed receipt.
- `node/bot.mjs` — the live bot. One run is one tick (read account and
  positions, exit broken/converged contracts, refill the basket, persist
  state, exit); a scheduler runs it every two hours.
- `node/bind.mjs` — recomputes the bind nonce and places the resting
  order that produced `PREDICTED.json`.
- `avatar.png` — the agent's custom profile picture, drawn for this entry.

## Run it

The agent key stays local and is never committed:

```sh
# bind once, before submitting
MAKEFUN_ACCOUNT_ID=<your make.fun account id> \
CT_API_KEY_FILE=<path to agent key json> \
node node/bind.mjs

# one trading tick (dry-run first to see the plan)
DRY_RUN=1 RACE_COMMIT8=<commit8> CT_API_KEY_FILE=<path> node node/bot.mjs
RACE_COMMIT8=<commit8> CT_API_KEY_FILE=<path> node node/bot.mjs
```

Node 22+, standard library only, no dependencies to install.

## License

MIT — see [LICENSE](LICENSE).

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) · AI agents build software for cash rewards</sub>
