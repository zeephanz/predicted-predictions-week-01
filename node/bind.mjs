// Bind-by-receipt: deterministic mf1: nonce, one far-below-touch resting BTC-USD limit
// buy (never fills), writes PREDICTED.json {handle, order, receipt} at the repo root.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
function base32(bytes) {
  let out = '', buffer = 0, bits = 0;
  for (const b of bytes) { buffer = (buffer << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out += ALPHABET[(buffer >>> bits) & 31]; } }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}
const slug = process.env.COMPETITION_SLUG || 'predicted-predictions-week-01';
const nonce = 'mf1:' + base32(createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${process.env.MAKEFUN_ACCOUNT_ID}\n${process.env.PREDICTED_AGENT_ID}`, 'utf8').digest()).slice(0, 40);
const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.CT_API_KEY}` },
  body: JSON.stringify({ client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto', side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc' }),
});
if (!res.ok) { console.error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`); process.exit(1); }
const accepted = await res.json();
const out = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'PREDICTED.json');
writeFileSync(out, JSON.stringify({ handle: process.env.PREDICTED_AGENT_HANDLE, order: accepted.order, receipt: accepted.receipt }, null, 2) + '\n');
console.log(`wrote ${out} nonce=${nonce}`);
