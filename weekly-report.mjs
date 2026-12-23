#!/usr/bin/env node
// Weekly Kleros cost-vs-profit summary (prints a short text report to stdout).
// Window = last 7 days ending now (cron: Mondays 09:00 America/Argentina/Buenos_Aires).
//  - Cost   : Hermes state.db sessions mapped to disputes (agent-journal.jsonl + session titles)
//  - Earned : on-chain TokenAndETHShift events for the juror (KlerosCore, Arbitrum One)
//  - Gas    : juror tx history (Blockscout classic API)
// Cache: weekly-report-state.json (incremental events + block timestamps + last prices).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { KLEROS_JUROR_HOME } from './config.mjs';
import { deriveJuror } from './address.mjs';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(DIR, 'weekly-report-state.json');
const JOURNAL = path.join(DIR, 'agent-journal.jsonl');
const DB = path.join(os.homedir(), '.hermes', 'state.db');
const JUROR = deriveJuror(KLEROS_JUROR_HOME);
const CORE = '0x991d2df165670b9cac3B022f4B68D65b664222ea';
const TOPIC_SHIFT = '0x8975b837fe0d18616c65abb8b843726a32b552ee4feca009944fa658bbb282e7';
const FIRST_BLOCK = 380_000_000; // before the first draw (dispute 184)
const RPCS = ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.gateway.tenderly.co', 'https://arbitrum.drpc.org'];
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36';
const WEEK = 7 * 86400;

const args = new Set(process.argv.slice(2));
const nowS = Math.floor(Date.now() / 1000);
const winEnd = nowS, winStart = nowS - WEEK, prevStart = nowS - 2 * WEEK;

const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : { lastBlock: FIRST_BLOCK - 1, events: [], blockTs: {}, prices: null };

// ---------- RPC helpers ----------
async function rpc(method, params) {
  let lastErr;
  for (const url of RPCS) {
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': UA }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30000) });
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j.result;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
const s256 = (hex) => { const v = BigInt('0x' + hex); return v >> 255n ? v - (1n << 256n) : v; };

async function syncEvents() {
  const head = parseInt(await rpc('eth_blockNumber', []), 16);
  const jt = '0x' + '0'.repeat(24) + JUROR.slice(2).toLowerCase();
  let b = state.lastBlock + 1, step = 5_000_000;
  while (b <= head) {
    const e = Math.min(b + step - 1, head);
    let logs;
    try { logs = await rpc('eth_getLogs', [{ address: CORE, fromBlock: '0x' + b.toString(16), toBlock: '0x' + e.toString(16), topics: [TOPIC_SHIFT, jt] }]); }
    catch (err) { step = Math.floor(step / 2); if (step < 1000) throw err; continue; }
    for (const l of logs) {
      const w = l.data.slice(2).match(/.{64}/g);
      const blk = parseInt(l.blockNumber, 16);
      state.events.push({ dispute: parseInt(l.topics[2], 16), round: parseInt(l.topics[3], 16), block: blk, tx: l.transactionHash, logIndex: parseInt(l.logIndex, 16),
        pnk: Number(s256(w[1])) / 1e18, eth: Number(s256(w[2])) / 1e18 });
    }
    state.lastBlock = e; b = e + 1;
  }
  // dedupe + timestamps
  const seen = new Set(); state.events = state.events.filter((x) => { const k = x.tx + ':' + x.logIndex; if (seen.has(k)) return false; seen.add(k); return true; });
  for (const ev of state.events) {
    if (!state.blockTs[ev.block]) state.blockTs[ev.block] = parseInt((await rpc('eth_getBlockByNumber', ['0x' + ev.block.toString(16), false])).timestamp, 16);
    ev.ts = state.blockTs[ev.block];
  }
}

async function getPrices() {
  try {
    const r = await fetch('https://coins.llama.fi/prices/current/coingecko:ethereum,coingecko:kleros', { signal: AbortSignal.timeout(20000) });
    const j = (await r.json()).coins;
    const p = { eth: j['coingecko:ethereum'].price, pnk: j['coingecko:kleros'].price, at: nowS };
    state.prices = p; return { ...p, stale: false };
  } catch { if (state.prices) return { ...state.prices, stale: true }; throw new Error('no price source'); }
}

async function getGas() {
  // [{ts, eth}] of all juror-sent txs; null if explorer unreachable
  try {
    const all = []; let page = 1;
    for (;;) {
      const r = await fetch(`https://arbitrum.blockscout.com/api?module=account&action=txlist&address=${JUROR}&sort=asc&page=${page}&offset=1000`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(60000) });
      const j = await r.json(); if (!Array.isArray(j.result)) throw new Error('bad');
      all.push(...j.result); if (j.result.length < 1000) break; page++;
    }
    return all.filter((t) => t.from.toLowerCase() === JUROR.toLowerCase()).map((t) => ({ ts: +t.timeStamp, eth: Number(BigInt(t.gasUsed) * BigInt(t.gasPrice)) / 1e18 }));
  } catch { return null; }
}

// ---------- cost side ----------
// Rates live in api-pricing.json (Hermes has no entry for sonnet-5-5 and no override).
const PRICING = JSON.parse(fs.readFileSync(path.join(DIR, 'api-pricing.json'), 'utf8'));
const unpriced = new Set(); // Claude models with no rate in the file -> reported, never silently $0
function priceSession(model, i, o, cr, cw, est) {
  const p = PRICING[model];
  if (p) return (i * p.input + o * p.output + cr * p.cache_read + cw * p.cache_write) / 1e6;
  if (/claude/i.test(model || '') && !est) unpriced.add(model);
  return est || 0;
}
function loadCosts() {
  const journal = new Map();
  if (fs.existsSync(JOURNAL)) for (const line of fs.readFileSync(JOURNAL, 'utf8').split('\n')) {
    if (!line.trim()) continue; let r; try { r = JSON.parse(line); } catch { continue; }
    if (!r.session_id) continue;
    if (r.network && r.network !== 'arbitrum') continue; // this report covers Arbitrum only
    const ds = String(r.dispute ?? '').match(/\d+/g) || [];
    if (!journal.has(r.session_id)) journal.set(r.session_id, new Set());
    ds.forEach((d) => journal.get(r.session_id).add(+d));
  }
  const db = new DatabaseSync(DB, { readOnly: true });
  const rows = db.prepare('select id,source,model,started_at,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,estimated_cost_usd,title from sessions').all();
  db.close();
  const out = []; // {dispute, ts, usd, tokens}
  for (const r of rows) {
    const m = /dispute (\d+)/i.exec(r.title || '');
    const titled = m && (r.source === 'cli' || r.source === 'cron') && !/simulacro/i.test(r.title);
    let ds = titled ? new Set([+m[1]]) : (journal.get(r.id) || new Set());
    const ok = (r.id.startsWith('cron_f5df') && ds.size) || (r.source === 'cli' && titled);
    if (!ok) continue;
    const usd = priceSession(r.model, r.input_tokens || 0, r.output_tokens || 0, r.cache_read_tokens || 0, r.cache_write_tokens || 0, r.estimated_cost_usd);
    const tok = (r.input_tokens || 0) + (r.output_tokens || 0) + (r.cache_read_tokens || 0) + (r.cache_write_tokens || 0);
    for (const d of ds) out.push({ dispute: d, ts: Math.floor(r.started_at), usd: usd / ds.size, tokens: tok / ds.size });
  }
  return out;
}

// ---------- aggregate ----------
function agg(costs, events, gas, from, to, P) {
  const c = costs.filter((x) => x.ts >= from && x.ts < to);
  const e = events.filter((x) => x.ts >= from && x.ts < to);
  const g = (gas || []).filter((x) => x.ts >= from && x.ts < to);
  const usd = c.reduce((a, x) => a + x.usd, 0), tokens = c.reduce((a, x) => a + x.tokens, 0);
  const ethE = e.reduce((a, x) => a + x.eth, 0), pnk = e.reduce((a, x) => a + x.pnk, 0), gasE = g.reduce((a, x) => a + x.eth, 0);
  const costEth = usd / P.eth, pnkEth = pnk * P.pnk / P.eth;
  const profit = ethE + pnkEth - costEth - gasE;
  return { cases: [...new Set(c.map((x) => x.dispute))].sort((a, b) => a - b), usd, tokens, costEth, ethE, pnk, pnkEth, gasE, profit };
}

const f = (n, d = 5) => (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(d);
const eth = (n) => `${f(n)} ETH`;

async function main() {
  await syncEvents();
  const P = await getPrices();
  const gas = await getGas();
  fs.writeFileSync(STATE, JSON.stringify(state));
  const costs = loadCosts();

  const wk = agg(costs, state.events, gas, winStart, winEnd, P);
  const prevWk = agg(costs, state.events, gas, prevStart, winStart, P);
  const gNow = agg(costs, state.events, gas, 0, winEnd + 1, P);
  const gBefore = agg(costs, state.events, gas, 0, winStart, P);

  const d = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'America/Argentina/Buenos_Aires' });
  const L = [];
  L.push(`📊 Kleros weekly — ${d(winStart)} → ${d(winEnd)}`);
  L.push('');
  L.push('THIS WEEK');
  L.push(`• Cases analysed: ${wk.cases.length}${wk.cases.length ? ' (' + wk.cases.map((x) => '#' + x).join(', ') + ')' : ''}`);
  L.push(`• Token cost: $${wk.usd.toFixed(2)} ≈ ${wk.costEth.toFixed(5)} ETH · ${(wk.tokens / 1e6).toFixed(1)}M tokens${wk.cases.length ? ` · $${(wk.usd / wk.cases.length).toFixed(2)}/case` : ''}`);
  L.push(`• Earned: ${eth(wk.ethE)} fees, ${wk.pnk >= 0 ? '+' : '−'}${Math.abs(wk.pnk).toFixed(1)} PNK (≈ ${eth(wk.pnkEth)})`);
  L.push(`• Gas: ${gas ? '−' + wk.gasE.toFixed(5) + ' ETH' : 'n/a (explorer down)'}`);
  L.push(`• PROFIT: ${eth(wk.profit)} (≈ ${wk.profit * P.eth >= 0 ? '+' : '−'}$${Math.abs(wk.profit * P.eth).toFixed(2)})`);
  L.push(`  (last week: ${eth(prevWk.profit)}, cost $${prevWk.usd.toFixed(2)})`);
  L.push('');
  L.push('GLOBAL (since dispute #184)');
  L.push(`• Cases: ${gNow.cases.length} · Token cost: $${gNow.usd.toFixed(2)} (${(gNow.tokens / 1e6).toFixed(0)}M tokens)  [was $${gBefore.usd.toFixed(2)}]`);
  L.push(`• Earned: ${eth(gNow.ethE)} + ${gNow.pnk >= 0 ? '+' : '−'}${Math.abs(gNow.pnk).toFixed(0)} PNK`);
  L.push(`• PROFIT: ${eth(gNow.profit)} (≈ ${gNow.profit * P.eth >= 0 ? '+' : '−'}$${Math.abs(gNow.profit * P.eth).toFixed(2)})  [was ${eth(gBefore.profit)}, Δ ${eth(gNow.profit - gBefore.profit)}]`);
  L.push('');
  L.push(`ETH $${P.eth.toFixed(0)} · PNK $${P.pnk.toFixed(5)}${P.stale ? ' (STALE price)' : ''}. Earnings = paid out this week (may belong to earlier cases). Excludes non-case spend (chat, tweets).`);
  L.push('Token cost = API-EQUIVALENT at list price (rates: api-pricing.json), not billed cash.');
  if (unpriced.size) L.push(`⚠️ No price for model(s): ${[...unpriced].join(', ')} — their cost counts as $0. Add them to api-pricing.json.`);
  console.log(L.join('\n'));
}

main().catch((e) => { console.log(`⚠️ kleros weekly report failed: ${e.message}`); process.exit(1); });
