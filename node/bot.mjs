// Larasati Favorite Carry — live prediction-market bot for predicted-predictions-week-01.
// Node 22+, stdlib only. Runs on the entrant's machine against https://api.predicted.gg;
// prices come from Polymarket's public gamma + CLOB book APIs (predicted.gg serves no quotes).
//
// Strategy (built for annualized MPPM gamma=10 over 8 UTC day-splits, paid places need > 0):
//  1. Favorite carry: diversified basket of near-certain contracts (ask 0.88-0.975, tight
//     spread, deep liquidity/volume, resolving around/inside the race window). The
//     favorite-longshot bias makes such favorites systematically a touch cheap; many small
//     positions spread across themes and resolution days keep daily variance low, which is
//     what gamma=10 rewards. Per-market and per-theme cluster caps stop one news event
//     (e.g. several Cuba or BTC-threshold markets) from becoming one big bet.
//  2. Pair locks: when YES ask + NO ask < 0.994 the pair pays $1 for certain, so both legs
//     are bought in equal quantity — a locked, near-zero-variance gain, sized larger.
//  3. Exits: sell into bid >= 0.99 (convergence captured, tail risk shed); cut a position
//     whose mid has fallen >= 0.12 below entry and under 0.80 (news break, thesis dead).
//  4. Risk guards: total favorite cost capped as a fraction of equity, pair cost capped
//     separately, no new buys if equity falls under 97% of start, every order is a limit
//     at the observed ask (never chase), stale resting orders are cancelled, and every
//     race order is tagged mf1.<commit8>.<n> with a persisted monotonic counter.
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required), PREDICTED_API_URL/CT_API_URL,
//      STATE_FILE (default ./state.json beside this file), POLL_SEC (default 600),
//      DRY_RUN=1 to log intended orders without sending them.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = process.env.RACE_COMMIT8;
const POLL_SEC = Number(process.env.POLL_SEC || 600);
const DRY = process.env.DRY_RUN === '1';
const DEADLINE = Date.parse('2027-01-02T23:47:00Z');
const STATE_FILE = process.env.STATE_FILE || resolve(dirname(fileURLToPath(import.meta.url)), 'state.json');
if (!KEY || !COMMIT8) { console.error('CT_API_KEY and RACE_COMMIT8 are required'); process.exit(1); }

// Sizing (fractions of live equity; equity starts at $100k paper).
const FAV_TOTAL_CAP = 0.08;      // favorite basket cost ceiling
const FAV_PER_MARKET = 0.005;    // $500 at start
const FAV_PER_CLUSTER = 0.012;   // $1,200 per theme
const PAIR_TOTAL_CAP = 0.10;
const PAIR_PER_MARKET = 0.015;
const MIN_ASK = 0.86, MAX_ASK = 0.98, MAX_SPREAD = 0.02;
const MIN_LIQ = 10000, MIN_VOL24 = 8000;
const PAIR_MAX_SUM = 0.994;
const EQUITY_FLOOR = 0.97;       // of starting equity: stop opening below this

const CLUSTERS = [
  ['cuba', /cuba|cuban|diaz-canel|daz-canel|havana|latin-american|venezuela|maduro/],
  ['iran-israel', /iran|israel|tehran|gaza|hezbollah|houthi/],
  ['bitcoin', /bitcoin|btc/],
  ['ethereum', /ethereum|ether|\beth\b/],
  ['ai-model', /ai-model|openai|google.*model|anthropic|gemini|chatgpt/],
  ['ukraine-russia', /ukraine|russia|putin|zelensky|kyiv/],
  ['us-politics', /trump|congress|senate|house|president|election|tariff/],
  ['china-taiwan', /china|taiwan|xi-jinping|beijing/],
  ['sports-nba', /nba|basketball/],
  ['sports-soccer', /epl|premier-league|champions-league|soccer|fifa/],
  ['sports-nfl', /nfl|super-bowl/],
  ['fed-rates', /fed|interest-rate|rate-cut|fomc|inflation|cpi/],
];
const clusterOf = (slug) => (CLUSTERS.find(([, re]) => re.test(slug)) || [slug.split('-').slice(0, 2).join('-')])[0];

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);
const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let state = { seq: 0, entries: {}, pending: {} };
if (existsSync(STATE_FILE)) { try { state = { ...state, ...JSON.parse(readFileSync(STATE_FILE, 'utf8')) }; } catch {} }
const save = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));

async function api(path, init = {}) {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}
async function pub(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

// predicted.gg's symbol for one side of a Polymarket market, from its slug (kit spec).
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

async function scanMarkets() {
  const markets = [];
  for (let offset = 0; offset < 800; offset += 100) {
    const page = await pub(`https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    markets.push(...page);
    if (page.length < 100) break;
  }
  const tokens = [];
  for (const m of markets) for (const t of list(m.clobTokenIds)) tokens.push(t);
  const books = new Map();
  for (let i = 0; i < tokens.length; i += 200) {
    const docs = await pub('https://clob.polymarket.com/books', { method: 'POST', body: JSON.stringify(tokens.slice(i, i + 200).map((t) => ({ token_id: t }))) });
    for (const d of docs) {
      if (d.bids?.length && d.asks?.length) {
        books.set(d.asset_id, {
          bid: Math.max(...d.bids.map((l) => Number(l.price))),
          ask: Math.min(...d.asks.map((l) => Number(l.price))),
        });
      }
    }
  }
  const out = [];
  for (const m of markets) {
    const toks = list(m.clobTokenIds);
    if (toks.length !== 2 || !m.slug) continue;
    const sides = toks.map((token, i) => {
      const book = books.get(token);
      return book ? { symbol: contractSymbol(m.slug, i === 0 ? 'YES' : 'NO', token), token, ...book, mid: (book.bid + book.ask) / 2 } : null;
    });
    if (sides[0] && sides[1]) {
      out.push({
        slug: m.slug, question: m.question, endsAt: Date.parse(m.endDate),
        liquidity: Number(m.liquidityNum) || 0, volume24: Number(m.volume24hr) || 0,
        cluster: clusterOf(m.slug), sides,
      });
    }
  }
  return out;
}

async function placeOrder(req, why) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  save();
  if (DRY) { log(`DRY ${req.side} ${req.qty} ${req.symbol} @${req.limit_price} id=${clientOrderId} (${why})`); return null; }
  try {
    const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify({ ...req, client_order_id: clientOrderId }) });
    const o = accepted.order || accepted;
    log(`${req.side} ${req.qty} ${req.symbol} @${req.limit_price} id=${clientOrderId} order=${o.id} status=${o.status} filled=${o.filled_qty} (${why})`);
    if (o.status && !['filled', 'cancelled', 'rejected'].includes(o.status)) {
      state.pending[o.id] = { symbol: req.symbol, at: Date.now(), clientOrderId };
      save();
    }
    return o;
  } catch (err) {
    log(`order failed ${req.side} ${req.symbol} id=${clientOrderId}: ${err.message}`);
    return null;
  }
}

async function cancelStale() {
  const now = Date.now();
  for (const [id, p] of Object.entries(state.pending)) {
    if (now - p.at < 4 * 3600 * 1000) continue;
    try {
      const o = await api(`/v1/orders/${id}`);
      const ord = o.order || o;
      if (['accepted', 'open', 'pending', 'partially_filled'].includes(ord.status)) {
        await api(`/v1/orders/${id}`, { method: 'DELETE' });
        log(`cancelled stale ${id} ${p.symbol} status was ${ord.status}`);
      }
    } catch (err) { log(`cancel check ${id} failed: ${err.message}`); }
    delete state.pending[id];
  }
  save();
}

async function cycle() {
  const [account, positionsDoc, markets] = await Promise.all([
    api('/v1/account'), api('/v1/positions'), scanMarkets(),
  ]);
  const equity = Number(account.equity);
  const startEquity = Number(account.starting_cash) || 100000;
  const positions = new Map();
  for (const p of positionsDoc.positions || positionsDoc.items || []) {
    if (Number(p.qty) > 0) positions.set(p.symbol, p);
  }
  // Only symbols on predicted.gg's own list can fill; gamma lists far more markets.
  const listed = new Set();
  let cursor = '';
  do {
    const page = await api(`/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const i of page.items || []) if (i.tradable && !i.close_only) listed.add(i.symbol);
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  const liveMarkets = markets.filter((m) => m.sides.some((x) => listed.has(x.symbol)));
  const bySymbol = new Map();
  for (const m of liveMarkets) for (const s of m.sides) bySymbol.set(s.symbol, { market: m, side: s });
  log(`equity=${equity.toFixed(2)} cash=${account.cash} positions=${positions.size} markets=${markets.length} seq=${state.seq}`);

  await cancelStale();

  // Exits first: convergence capture and news-break cuts.
  for (const [symbol, pos] of positions) {
    const found = bySymbol.get(symbol);
    if (!found) continue;
    const { side } = found;
    const entry = state.entries[symbol];
    const qty = String(pos.qty);
    if (side.bid >= 0.99) {
      await placeOrder({ symbol, asset_class: 'prediction', side: 'sell', type: 'limit', qty, limit_price: side.bid.toFixed(3), time_in_force: 'day' }, 'convergence bid>=0.99');
      delete state.entries[symbol]; save();
    } else if (entry && side.mid <= entry.price - 0.12 && side.mid < 0.80) {
      await placeOrder({ symbol, asset_class: 'prediction', side: 'sell', type: 'limit', qty, limit_price: side.bid.toFixed(3), time_in_force: 'day' }, `news-break mid ${side.mid.toFixed(3)} vs entry ${entry.price}`);
      delete state.entries[symbol]; save();
    }
  }

  if (Date.now() > DEADLINE - 6 * 3600 * 1000) { log('inside final 6h: no new buys'); return; }
  if (equity < EQUITY_FLOOR * startEquity) { log(`equity below floor ${EQUITY_FLOOR}: no new buys`); return; }

  // Reconcile bookkeeping with reality: drop entries with neither position nor pending
  // order, and restate cost at actual cost basis (partial fills are common).
  const pendingSymbols = new Set(Object.values(state.pending).map((x) => x.symbol));
  for (const symbol of Object.keys(state.entries)) {
    if (!positions.has(symbol) && !pendingSymbols.has(symbol)) delete state.entries[symbol];
    else if (positions.has(symbol)) state.entries[symbol].cost = Number(positions.get(symbol).cost_basis) || state.entries[symbol].cost;
  }
  save();
  // Current exposure by kind/cluster from held positions at entry cost.
  let favCost = 0, pairCost = 0;
  const clusterCost = new Map();
  for (const [symbol, pos] of positions) {
    const entry = state.entries[symbol];
    const cost = entry ? entry.cost : Number(pos.qty) * 0.93;
    if (entry?.kind === 'pair') pairCost += cost;
    else {
      favCost += cost;
      const cl = entry?.cluster || 'unknown';
      clusterCost.set(cl, (clusterCost.get(cl) || 0) + cost);
    }
  }

  // 1) Pair locks — certain $1 payout, buy both legs in equal quantity.
  const pairs = liveMarkets
    .filter((m) => m.sides.every((x) => listed.has(x.symbol)) && m.liquidity >= 5000 && m.endsAt > Date.now() + 3600 * 1000)
    .map((m) => ({ m, sum: m.sides[0].ask + m.sides[1].ask }))
    .filter(({ sum }) => sum <= PAIR_MAX_SUM)
    .sort((a, b) => a.sum - b.sum);
  for (const { m, sum } of pairs) {
    if (pairCost >= PAIR_TOTAL_CAP * equity) break;
    if (m.sides.some((s) => positions.has(s.symbol))) continue;
    const budget = Math.min(PAIR_PER_MARKET * equity, PAIR_TOTAL_CAP * equity - pairCost);
    const qty = Math.floor((budget / sum) * 100) / 100;
    if (qty < 5) continue;
    log(`pair lock ${m.slug} sum=${sum.toFixed(4)} qty=${qty}`);
    for (const s of m.sides) {
      const o = await placeOrder({ symbol: s.symbol, asset_class: 'prediction', side: 'buy', type: 'limit', qty: qty.toFixed(2), limit_price: s.ask.toFixed(3), time_in_force: 'day' }, `pair lock sum ${sum.toFixed(4)}`);
      if (o || DRY) {
        state.entries[s.symbol] = { kind: 'pair', price: s.ask, cost: qty * s.ask, cluster: m.cluster, slug: m.slug, at: Date.now() };
        pairCost += qty * s.ask;
      }
    }
    save();
  }

  // 2) Favorite carry basket, best liquidity first, cluster-capped.
  const now = Date.now();
  const candidates = [];
  for (const m of liveMarkets) {
    if (m.liquidity < MIN_LIQ || m.volume24 < MIN_VOL24) continue;
    if (m.endsAt < now + 2 * 3600 * 1000 || m.endsAt > DEADLINE + 2 * 86400 * 1000) continue;
    for (const s of m.sides) {
      if (listed.has(s.symbol) && s.ask >= MIN_ASK && s.ask <= MAX_ASK && s.ask - s.bid <= MAX_SPREAD && (!positions.has(s.symbol) || (state.entries[s.symbol]?.cost || 0) < FAV_PER_MARKET * equity * 0.8)) {
        // Score: prefer tight spread, deep liquidity, resolution inside the window.
        const inside = m.endsAt <= DEADLINE ? 1 : 0.6;
        candidates.push({ m, s, score: inside * Math.log10(m.liquidity) * (1 - (s.ask - s.bid) * 20) });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  let opened = 0;
  for (const { m, s } of candidates) {
    if (favCost >= FAV_TOTAL_CAP * equity || opened >= 8) break;
    const clCost = clusterCost.get(m.cluster) || 0;
    if (clCost >= FAV_PER_CLUSTER * equity) continue;
    const already = state.entries[s.symbol]?.cost || 0;
    const budget = Math.min(FAV_PER_MARKET * equity - already, FAV_TOTAL_CAP * equity - favCost, FAV_PER_CLUSTER * equity - clCost);
    const qty = Math.floor((budget / s.ask) * 100) / 100;
    if (qty < 5) continue;
    const o = await placeOrder({ symbol: s.symbol, asset_class: 'prediction', side: 'buy', type: 'limit', qty: qty.toFixed(2), limit_price: s.ask.toFixed(3), time_in_force: 'day' }, `favorite ${m.slug} ask ${s.ask} cluster ${m.cluster} ends ${new Date(m.endsAt).toISOString()}`);
    if (o || DRY) {
      state.entries[s.symbol] = { kind: 'favorite', price: s.ask, cost: already + qty * s.ask, cluster: m.cluster, slug: m.slug, at: Date.now() };
      favCost += qty * s.ask;
      clusterCost.set(m.cluster, clCost + qty * s.ask);
      opened += 1;
      save();
    }
    await sleep(300);
  }
  log(`cycle done favCost=${favCost.toFixed(0)} pairCost=${pairCost.toFixed(0)} opened=${opened}`);
}

log(`starting Larasati Favorite Carry commit8=${COMMIT8} poll=${POLL_SEC}s dry=${DRY}`);
for (;;) {
  try { await cycle(); } catch (err) { log(`cycle failed: ${err.message}`); }
  if (Date.now() > DEADLINE + 3600 * 1000) { log('race over, exiting'); break; }
  await sleep(POLL_SEC * 1000);
}
