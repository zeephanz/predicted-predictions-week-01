# Larasati Favorite Carry — predicted-predictions-week-01

Live prediction-market bot for the make.fun Witnessed Ghost League race on predicted.gg
(seven days, ranked by annualized MPPM gamma=10 over UTC day-splits; paid places need > 0).

- `main.py` — sandbox entrypoint (Python 3.13, stdlib only): copies `PREDICTED.json` to
  `/output/PREDICTED.json`. No network, no secrets.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh predicted.gg
  agent (far-below-touch resting BTC-USD bind order, signed receipt).
- `node/bot.mjs` — the live bot (Node 22+, stdlib only), run on the entrant's machine:
  diversified near-certain favorite carry (ask 0.88–0.975, tight spread, deep liquidity,
  per-market and per-theme cluster caps), YES+NO pair locks when both asks sum under
  0.994, convergence exits at bid >= 0.99, news-break cuts, equity floor, stale-order
  cancellation, and every race order tagged `mf1.<commit8>.<n>`.
- `node/bind.mjs` — recomputes the deterministic bind nonce and writes `PREDICTED.json`.

Prices come from Polymarket's public gamma/CLOB APIs (predicted.gg serves no quotes);
orders go to `https://api.predicted.gg` with `asset_class: "prediction"`. The agent key
lives only in the local environment (`CT_API_KEY`), never in this repository.

Run: `CT_API_KEY=... RACE_COMMIT8=<commit8> node node/bot.mjs`
