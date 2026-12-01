// 二圣 meme strategy — NEW-TOKEN DETECTOR (read-only). No buys/sells/approvals anywhere in this file.
// Usage: node meme/detect.mjs            -> run loop, append to meme/new_tokens.jsonl
//        node meme/detect.mjs quote <platform> <token> [bnb]   -> preview buy/sell quote only
import { MEME_DIR, CODE_MEME_DIR, DATA_DIR } from '../core/paths.mjs';
import fs from 'node:fs';
import { Worker } from 'node:worker_threads';
import { ethers } from 'ethers';
import * as R from './rpcpool.mjs';
import { STOCK_QUOTES } from '../stock_quotes.mjs';   // 
const DIR = MEME_DIR, CODE = CODE_MEME_DIR;
const OUT = DIR + 'new_tokens.jsonl', CAND = DIR + 'unknown_factories.jsonl', ERR = DIR + 'detect_errors.log', STATE = DIR + 'detect_state.json', STATUS = DIR + 'detect_status.json';
const A = {
  TM2: '0x5c952063c7fc8610FFDB798152D69F0B9550762b', FOUR_HELPER3: '0xF251F83e40a78868FcfA3FA4599Dad6494E46034',
  OPENFOUR: '0xebe7b6c1089d9f72ad07f34e36d898e44e5e27f3', OPENFOUR_REG: '0x912CEf0C3aE9Ab6eB3Ec87cab69371cFb317Ab94',
  FLAP: '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0', FLAP_READER: '0x18Aa6C93f1887a243fdc348C9A77F5136555174a', FLAP_AGENT_PORTAL: '0x49387D2E6cbF8FefE856e3FBc3E98a01aC3af062',
  GENIUS: '0x37eE8AeE29C5efd3C1A7edA6dF3F510779928a37', GENIUS_ROUTER: '0xd8b71b46498A36A4607EAb5C735BeE1DAb7F263d', GENIUS_OLD: '0x78EAE9537C0ef90DFe9B7ae964682Fe8138afe31',
  CL_QUOTER: '0xd0737C9762912dD34c3271197E362Aa736Df0926',
  GANG_OLD: '0x315Ba2e8952D06094CC636b2B84229FA32fb23A7', GANG_NEW: '0x631e66560F4FAE4e486B65349edE48189E48B029',
};
const GANG_PADS = ['0x1B8F3f69DFa0a7F63d308C7EB0Fd38D8b099966E', '0xF81C4E51c48466c6025B0165b1Ea0F6978c712cb', '0x60aee38576035E757deD30fF8db8A8DA476430C1', '0x15CFD2dc8278Fb87a1783ef42111618E20874365', '0x770331a9accdb53acb4a45b6c5b7d151fadce557', '0xe90851a90c6278e3d6e4c24320101f8b13d90a11'];
const V3PADS = new Set(GANG_PADS.slice(3).map((x) => x.toLowerCase()));
const KNOWN = new Set([...Object.values(A), ...GANG_PADS, '0xE040445690Aa56C8b68B7f7038C7b2562B5079C4', '0xEC4549caDcE5DA21Df6E6422d448034B5233bFbC', '0xdbcfbEB2849c0A7dFAc8B302FF9cF1471F7859A3', '0xaB3eAD42ec2587D16BAE8f2c9Fb133c533C7fAAf', '0xC55820f24015bE7c4f18949D9e1363A3609B300e', '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', '0x10ED43C718714eb63d5aA57B78B54704E256024E'].map((x) => x.toLowerCase()));

const flapI = new ethers.Interface(JSON.parse(fs.readFileSync(CODE + 'flap_portal_abi.json')).abi);
const genI = new ethers.Interface(JSON.parse(fs.readFileSync(CODE + 'genius_factory_abi.json')).abi);
const tm2I = new ethers.Interface(['event TokenCreate(address creator, address token, uint256 requestId, string name, string symbol, uint256 totalSupply, uint256 launchTime, uint256 launchFee)']);
const ofI = new ethers.Interface(['event TokenCreated(uint256 requestId, uint256 indexed presetId, address indexed creator, address indexed token, string name, string symbol, uint256 maxSupply, uint256 saleAmount, uint256 raiseAmount, uint256 initialPrice, address quoteAsset, address vault, address curveModule, address tradeModule, address migrateModule, address customData, address tokenModule, string tokenMetaUri, uint256 flags, bytes encodedTags)',
  'function estimateBuyByBudget(address token, address trader, uint256 budget, uint256 x, bytes data) view returns (uint256 curveQuote, uint256 totalFee, uint256 userPays, uint256 userReceives, uint256 tokenAmount, uint256 executionPrice)',
  'function estimateSell(address token, address trader, uint256 amount, uint256 x, bytes data) view returns (uint256 curveQuote, uint256 totalFee, uint256 userPays, uint256 userReceives, uint256 tokenAmount, uint256 executionPrice)']);
const regI = new ethers.Interface(['function tagOf(bytes8) view returns (string)']);
const gangI = new ethers.Interface(['event Created(address indexed token, address indexed creator, string name, string symbol, string logoURI, address quote, uint256 basePrice, (uint256 raiseBnb, uint16 baseQuota, uint8 inviteBonus, uint8 maxPerTx, uint16 holdBps, uint16 mintFeeBps, uint16 exitFeeBps, uint16 devCutBps, uint16 buyBps, uint16 sellTaxBps, uint32 launchDelay, uint32 window, uint8 windowCapMul, bool postMint, uint8 tierMode, uint16 stepBps, uint32 stepShares, uint16 maxMulX100, uint16 supplyCapMul) cfg)']);
const helperI = new ethers.Interface(['function getTokenInfo(address) view returns (uint256 version, address tokenManager, address quote, uint256 lastPrice, uint256 tradingFeeRate, uint256 minTradingFee, uint256 launchTime, uint256 offers, uint256 maxOffers, uint256 funds, uint256 maxFunds, bool liquidityAdded)',
  'function tryBuy(address token, uint256 amount, uint256 funds) view returns (address tokenManager, address quote, uint256 estimatedAmount, uint256 estimatedCost, uint256 estimatedFee, uint256 amountMsgValue, uint256 amountApproval, uint256 amountFunds)',
  'function trySell(address token, uint256 amount) view returns (address tokenManager, address quote, uint256 funds, uint256 fee)']);
const erc20 = new ethers.Interface(['function name() view returns (string)', 'function symbol() view returns (string)', 'function totalSupply() view returns (uint256)', 'event Transfer(address indexed from, address indexed to, uint256 value)']);
const curveI = new ethers.Interface(['function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)', 'function reservedTokens() view returns (uint256)', 'function feeBps() view returns (uint256)', 'function creatorTaxBps() view returns (uint256)', 'function launchedAt() view returns (uint256)', 'function graduated() view returns (bool)', 'function sellableTokens() view returns (uint256)', 'function pairToken() view returns (address)']);
const clqI = new ethers.Interface(['function quoteExactInputSingle(((address currency0, address currency1, address hooks, address poolManager, uint24 fee, bytes32 parameters) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)']);
const poolKeyI = new ethers.Interface(['function poolKeyFor(address) view returns ((address currency0, address currency1, address hooks, address poolManager, uint24 fee, bytes32 parameters))']);
const flapReaderI = new ethers.Interface(['function marketPage(uint256 cursor,uint256 limit) view returns (address[] marketAddresses,uint256 nextCursor,uint256 total)']);

const ev = (i, n) => i.getEvent(n).topicHash;
const T = {
  tm2: ev(tm2I, 'TokenCreate'), of: ev(ofI, 'TokenCreated'), gen: ev(genI, 'TokenLaunched'), gangNew: ev(gangI, 'Created'),
  gangV2: '0xd23a447045c377a966a79f59983bae21db7b92fead61df8ace4aea5628043791', gangOld: '0xe57a519fe6a031fac5d360f4b8ce246c86dd280b40dc37b68c0a7cc7394ef9c0', gangV3: '0x416fe98c8f1ea2977674a1a4ee6252eb72597a8392fc2d7d0599a2bf5d8fdb63',
  fCreated: ev(flapI, 'TokenCreated'), fVer: ev(flapI, 'TokenVersionSet'), fQuote: ev(flapI, 'TokenQuoteSet'), fTax: ev(flapI, 'FlapTokenTaxSet'), fATax: ev(flapI, 'FlapTokenAsymmetricTaxSet'),
  fNft: ev(flapI, 'FlapNFTGated'), fMax: ev(flapI, 'FlapTokenMaxBuyPerOriginSet'), fMig: ev(flapI, 'TokenMigratorSet'), fExt: ev(flapI, 'TokenExtensionEnabled'),
};
// OpenFour tag dictionary (tagId = bytes8(keccak(tag))) from openfour-docs §11.1; unknown ids resolved via Registry.tagOf
const TAGS = ['token.standard', 'token.tax', 'token.tax.binance_agent', 'token.strategy_tax', 'token.creator_rewards', 'token.uni', 'token.tapeout', 'module.token.standard', 'module.token.tax', 'module.token.strategy_tax', 'module.token.creator_rewards', 'module.token.uni', 'module.token.tapeout', 'module.token.binance_agent', 'module.vault.standard', 'module.vault.tax_bonding', 'module.vault.tapeout', 'module.curve.bonding', 'module.curve.bonding_binance_agent', 'module.curve.flat', 'module.trade.simple', 'module.trade.tax_bonding', 'module.trade.tax_bonding_binance_agent', 'module.trade.tapeout', 'module.trade.tapeout_whitelist', 'module.migrate.pcs_v2', 'module.migrate.pcs_v4', 'module.migrate.bonding_pcs_v4', 'module.migrate.pcs_v4_sih', 'module.migrate.bonding_lista_v2'];
const tagDict = new Map(TAGS.map((t) => [ethers.dataSlice(ethers.id(t), 0, 8), t]));
async function tagName(id) { if (/^0x0+$/.test(id)) return null; if (!tagDict.has(id)) tagDict.set(id, await R.read(A.OPENFOUR_REG, regI, 'tagOf', [id]).catch(() => 'unknown:' + id)); return tagDict.get(id); }

try { if (process.stdout._handle?.setBlocking) process.stdout._handle.setBlocking(true); } catch {}   // detect.log was stale (block-buffered when redirected)
// flip back to non-blocking after the start lines are out — a blocked stdout write froze the main thread for 275s while the heartbeat worker kept running
setTimeout(() => { try { process.stdout._handle?.setBlocking(false); } catch {} }, 0);
const log = (...a) => console.log(new Date().toLocaleString('sv-SE'), ...a);
const errlog = (where, e) => { fs.appendFileSync(ERR, `${new Date().toISOString()} ${where} ${String(e?.message || e).slice(0, 200)}\n`); counts.errors = (counts.errors || 0) + 1; };
const counts = {};
const PRESETS = { '1778027615723': 'openfour-tax', '1778027615735': 'openfour-agent-tax' };
const modeClass = (o) => { const m = String(o.mode);
  if (o.platform === 'four') { if (m.startsWith('tm2')) return m === 'tm2-bnb' ? 'four-classic-bnb' : 'four-classic-quote'; const id = m.split(':')[1]; return PRESETS[id] || (/agent/.test(m) ? 'openfour-agent' : /tax/.test(m) ? 'openfour-tax' : 'openfour-preset-' + id); }
  if (o.platform === 'flap') { if (m === 'agent-zone') return 'flap-agent'; const t = /tax(\d+)\/(\d+)/.exec(m); const mx = t ? Math.max(+t[1], +t[2]) : 0; return `flap-${m.split(':')[0]}-${m.includes('nft-gated') ? 'nft' : 'open'}-${m.includes(':quote:') ? 'quote' : 'bnb'}-${mx ? 'tax' : 'notax'}`; }
  if (o.platform === 'gang') return m.startsWith('newmode') ? 'gang-newmode-agent' : m.startsWith('v3') ? 'gang-v3' : m.startsWith('v1') ? 'gang-v1-old' : 'gang-v2';
  if (o.platform === 'genius') return 'genius-' + (m.endsWith(':bnb') ? 'bnb' : 'quote');
  if (o.platform === 'dex') return 'dex-' + m.replace(/[:]/g, '-').toLowerCase();
  return 'unclassified'; };
const LP = new Set();   // launchpad tokens seen (so their graduation PairCreated is not reported as a direct-DEX launch)
let emittedN = 0;
const emit = (o) => { o = { ...o, modeClass: modeClass(o) }; if (o.token && o.platform !== 'dex') LP.add(lc(o.token)); const rec = { time: new Date().toISOString(), ...o }; fs.appendFileSync(OUT, JSON.stringify(rec) + '\n'); const k = `${o.platform}:${o.mode}`; counts[k] = (counts[k] || 0) + 1; emittedN++; };
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE)) : { last: 0, flapAgentSeen: [], cand: {} };
const save = () => fs.writeFileSync(STATE, JSON.stringify(state));
const erc = async (t) => { const [n, s] = await Promise.all([R.read(t, erc20, 'name').catch(() => ''), R.read(t, erc20, 'symbol').catch(() => '')]); return { name: n, symbol: s }; };
const lc = (x) => String(x).toLowerCase();

const mapLimit = async (items, n, fn) => {
  if (!items.length) return;
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const j = i++; if (j >= items.length) return; await fn(items[j], j); }
  }));
};

async function handleBatch(logs, blockTs) {
  const flap = new Map();   // token -> info (events of one creation arrive together)
  const jobs = [];
  for (const l of logs) {
    const t0 = l.topics[0]; const addr = lc(l.address); const ts = blockTs(l.blockNumber);
    try {
      if (addr === lc(A.TM2) && t0 === T.tm2) {
        jobs.push(async () => {
          const e = tm2I.parseLog(l).args; let quote = null;
          const inf = await R.read(A.FOUR_HELPER3, helperI, 'getTokenInfo', [e.token]).catch(() => null); if (inf) quote = inf.quote;
          emit({ platform: 'four', mode: quote && lc(quote) !== ethers.ZeroAddress ? 'tm2-quote:' + quote : 'tm2-bnb', token: lc(e.token), name: e.name, symbol: e.symbol, creator: lc(e.creator), blockTime: ts, launchTime: Number(e.launchTime), agentOnly: false, perWalletCap: null, canTrade: 'ft(four-tm2)' , block: l.blockNumber });
        });
      } else if (addr === lc(A.OPENFOUR) && t0 === T.of) {
        jobs.push(async () => {
          const e = ofI.parseLog(l).args; const h = e.encodedTags; let tags = {};
          if (ethers.dataLength(h) === 57) { const k = ['token', 'tokenModule', 'vault', 'curve', 'trade', 'migrate', 'customData']; const names = await Promise.all(k.map((_, i) => tagName(ethers.dataSlice(h, 1 + 8 * i, 9 + 8 * i)))); for (let i = 0; i < 7; i++) tags[k[i]] = names[i]; }
          const agent = /binance_agent/.test(tags.trade || '') || String(e.presetId) === '1778027615735';
          emit({ platform: 'four', mode: `openfour:${e.presetId}:${(tags.token || '?')}/${(tags.migrate || '?').replace('module.migrate.', '')}`, token: lc(e.token), name: e.name, symbol: e.symbol, creator: lc(e.creator), blockTime: ts, agentOnly: agent,
            perWalletCap: agent ? { tokens: ethers.formatEther(e.maxSupply / 100n), rule: '1% maxSupply, clamp+refund' } : null, quote: lc(e.quoteAsset), raise: ethers.formatEther(e.raiseAmount), tags, canTrade: ['1778027615735','1778027615723'].includes(String(e.presetId)) ? 'ft(openfour)' : 'no', block: l.blockNumber });
        });
      } else if (addr === lc(A.GENIUS) && t0 === T.gen) {
        jobs.push(async () => {
          const e = genI.parseLog(l).args; const m = await erc(e.token);
          emit({ platform: 'genius', mode: `m4.2:cfg${e.launchConfigId}${lc(e.pairToken) === ethers.ZeroAddress ? ':bnb' : ':' + lc(e.pairToken)}`, token: lc(e.token), ...m, creator: lc(e.deployer), curve: lc(e.curve), blockTime: ts, agentOnly: false, perWalletCap: null, snipeTax: '99%->0 over 15s; no buy before launchedAt+15s', graduation: ethers.formatEther(e.graduationThreshold) + ' BNB -> PCS Infinity CL', canTrade: 'quote-only', block: l.blockNumber });
        });
      } else if (addr === lc(A.GANG_NEW) && t0 === T.gangNew) {
        jobs.push(async () => {
          const e = gangI.parseLog(l).args;
          emit({ platform: 'gang', mode: 'newmode-631e', token: lc(e.token), name: e.name, symbol: e.symbol, creator: lc(e.creator), blockTime: ts, agentOnly: true, perWalletCap: { shares: Number(e.cfg.baseQuota), sharePriceBnb: ethers.formatEther(e.basePrice), bnb: ethers.formatEther(BigInt(e.cfg.baseQuota) * e.basePrice) }, canTrade: 'gang_newmode', block: l.blockNumber });
        });
      } else if (GANG_PADS.some((p) => lc(p) === addr) || addr === lc(A.GANG_OLD)) {
        if (![T.gangV2, T.gangV3, T.gangOld].includes(t0) || !l.topics[1]) continue;
        jobs.push(async () => {
          const token = '0x' + l.topics[1].slice(26); const m = await erc(token); const v3 = V3PADS.has(addr);
          emit({ platform: 'gang', mode: (addr === lc(A.GANG_OLD) ? 'v1-old' : v3 ? 'v3-' : 'v2-') + addr.slice(2, 6), token, ...m, creator: l.topics[2] ? '0x' + l.topics[2].slice(26) : null, blockTime: ts, agentOnly: v3 ? 'unverified' : false, perWalletCap: v3 ? { rule: '1% supply, walletRoom(token,wallet)' } : null, canTrade: 'ft/watch_gang', block: l.blockNumber });
        });
      } else if (addr === lc(A.FLAP)) {
        const e = flapI.parseLog(l); if (!e) continue; const a = e.args;
        const tok = lc(e.name === 'TokenCreated' ? a.token : a[0]); const f = flap.get(tok) || { token: tok }; flap.set(tok, f);
        if (e.name === 'TokenCreated') Object.assign(f, { created: true, name: a.name, symbol: a.symbol, creator: lc(a.creator), blockTime: ts, block: l.blockNumber });
        else if (e.name === 'TokenVersionSet') f.version = Number(a[1]);
        else if (e.name === 'TokenQuoteSet') f.quote = lc(a[1]);
        else if (e.name === 'FlapTokenTaxSet') f.taxBps = Number(a[1]);
        else if (e.name === 'FlapTokenAsymmetricTaxSet') { f.buyTaxBps = Number(a[1]); f.sellTaxBps = Number(a[2]); }
        else if (e.name === 'FlapNFTGated') f.nftGate = lc(a[1]);
        else if (e.name === 'FlapTokenMaxBuyPerOriginSet') f.maxBuy = { bps: Number(a[1]), tokens: ethers.formatEther(a[2]) };
        else if (e.name === 'TokenMigratorSet') f.migrator = Number(a[1]);
        else if (e.name === 'TokenExtensionEnabled') f.ext = a[1];
      }
    } catch (e) { errlog('decode ' + addr + ' ' + l.transactionHash, e); }
  }
  const emitFlap = () => {
    for (const f of flap.values()) {
      if (!f.created || f._emitted) continue;
      const q = !f.quote || f.quote === ethers.ZeroAddress ? 'bnb' : f.quote;
      const tax = f.buyTaxBps != null ? `tax${f.buyTaxBps}/${f.sellTaxBps}` : f.taxBps ? `tax${f.taxBps}` : 'notax';
      emit({ platform: 'flap', mode: `v${f.version ?? '?'}:${f.nftGate ? 'nft-gated' : 'open'}:${q === 'bnb' ? 'bnb' : 'quote'}:${tax}`, token: f.token, name: f.name, symbol: f.symbol, creator: f.creator, blockTime: f.blockTime, agentOnly: false, nftGate: f.nftGate || null,
        perWalletCap: f.maxBuy ? { ...f.maxBuy, rule: 'per tx.origin' } : null, quote: q, migrator: f.migrator ?? null, ext: f.ext || null, canTrade: 'quote-only (preview)', block: f.block });
      f._emitted = true;
    }
  };
  emitFlap();   // flap events need no extra RPC — don't wait behind four/gang metadata
  // four/genius/gang metadata must not block the scan loop or hold back state.last
  if (jobs.length) bgRun(mapLimit(jobs, 8, (fn) => fn().catch((e) => errlog('batch-job', e))));
}

// Flap Agent zone has no event address: poll Reader.marketPage
async function pollFlapAgent(first) {
  const p0 = await R.read(A.FLAP_READER, flapReaderI, 'marketPage', [0n, 16n]); const total = Number(p0.total);
  const seen = new Set(state.flapAgentSeen); const fresh = [];
  for (let s = 0; s < total; s += 16) { const p = s === 0 ? p0 : await R.read(A.FLAP_READER, flapReaderI, 'marketPage', [BigInt(s), 16n]); for (const m of p.marketAddresses) if (!seen.has(lc(m))) { seen.add(lc(m)); fresh.push(lc(m)); } }
  state.flapAgentSeen = [...seen];
  if (!first) for (const m of fresh) emit({ platform: 'flap', mode: 'agent-zone', token: null, market: m, name: null, symbol: null, creator: null, agentOnly: true, perWalletCap: { rule: 'marketDetail.maxWalletShares' }, canTrade: 'ft(flap)' });
  return { total, fresh: fresh.length };
}

// Unknown-factory scanner: big ERC20 mints from 0x0 in recent blocks -> receipt -> which non-token contracts emitted logs in that tx
const ZERO32 = ethers.zeroPadValue('0x', 32);
async function scanUnknown(head) {
  const from = head - 120; const logs = await R.getLogs({ topics: [ev(erc20, 'Transfer'), ZERO32] }, from, head, 25);
  const txs = new Map(); for (const l of logs) { if (l.data.length !== 66) continue; const v = BigInt(l.data); if (v < 10n ** 26n) continue; if (!txs.has(l.transactionHash)) txs.set(l.transactionHash, lc(l.address)); }
  let checked = 0, flagged = 0;
  for (const [h, token] of [...txs].slice(0, 25)) {
    const rc = await R.call('eth_getTransactionReceipt', [h]).catch(() => null); if (!rc) continue; checked++;
    const emitters = [...new Set(rc.logs.map((x) => lc(x.address)))];
    if (emitters.some((x) => KNOWN.has(x))) continue;
    const others = emitters.filter((x) => x !== token); const key = (lc(rc.to || '') || 'create') + '|' + others.sort().join(',');
    const c = state.cand[key] ||= { to: lc(rc.to || ''), emitters: others, n: 0, tokens: [] }; c.n++; if (c.tokens.length < 5) c.tokens.push(token);
    if (c.n === 2) { flagged++; fs.appendFileSync(CAND, JSON.stringify({ time: new Date().toISOString(), ...c, note: 'tx creates ERC20 (>=1e8 tokens) via contract not in known launchpad list' }) + '\n'); }
  }
  return { mints: txs.size, checked, flagged };
}

// ---------------- quote / preview (CLI only, never sends) ----------------
export async function quote(platform, token, bnb = '0.01') {
  const amt = ethers.parseEther(bnb); token = ethers.getAddress(token);
  if (platform === 'four') {
    const b = await R.read(A.FOUR_HELPER3, helperI, 'tryBuy', [token, 0n, amt]); const s = await R.read(A.FOUR_HELPER3, helperI, 'trySell', [token, b.estimatedAmount]);
    return { buyTokens: ethers.formatEther(b.estimatedAmount), cost: ethers.formatEther(b.estimatedCost), fee: ethers.formatEther(b.estimatedFee), sellBackBnb: ethers.formatEther(s.funds - s.fee) };
  }
  if (platform === 'openfour') {
    const b = await R.read(A.OPENFOUR, ofI, 'estimateBuyByBudget', [token, ethers.ZeroAddress, amt, 0n, '0x']);
    return { buyTokens: ethers.formatEther(b.tokenAmount), userPays: ethers.formatEther(b.userPays), note: 'Agent preset: real cap = 1% maxSupply per wallet' };
  }
  if (platform === 'flap') {
    const st = await R.read(A.FLAP, flapI, 'getTokenV8Safe', [token]).catch(() => null);
    const qt = st && st.quoteTokenAddress && lc(st.quoteTokenAddress) !== ethers.ZeroAddress ? st.quoteTokenAddress : ethers.ZeroAddress;
    const qx = async (i, o, a) => flapI.decodeFunctionResult('quoteExactInput', await R.call('eth_call', [{ to: A.FLAP, data: flapI.encodeFunctionData('quoteExactInput', [{ inputToken: i, outputToken: o, inputAmount: a }]) }, 'latest']))[0];
    const out = await qx(qt, token, amt); const circ = st ? BigInt(st.circulatingSupply) : out; const sAmt = out < circ ? out : circ; const back = sAmt > 0n ? await qx(token, qt, sAmt).catch((e) => 'revert:' + e.message.slice(0, 60)) : 0n;
    return { status: st ? Number(st.status) : null, version: st ? Number(st.tokenVersion) : null, quoteToken: st?.quoteTokenAddress, buyTaxBps: st ? Number(st.buyTaxRate) : null, sellTaxBps: st ? Number(st.sellTaxRate) : null, buyTokens: ethers.formatEther(out), sellBack: typeof back === 'bigint' ? ethers.formatEther(back) : back, sellQuotedTokens: ethers.formatEther(sAmt), note: 'amount is in the token\'s quote asset; non-BNB quote needs a swap first' };
  }
  if (platform === 'genius') {
    const lt = await R.read(A.GENIUS, genI, 'getLaunchedToken', [token]); const c = lt.curve;
    const [[Q, Tk], res, fee, tax, at, grad] = await Promise.all([R.read(c, curveI, 'getReserves').then((r) => [r[0], r[1]]), R.read(c, curveI, 'reservedTokens'), R.read(c, curveI, 'feeBps'), R.read(c, curveI, 'creatorTaxBps'), R.read(c, curveI, 'launchedAt'), R.read(c, curveI, 'graduated').catch(() => false)]);
    const now = Math.floor(Date.now() / 1000); const blocked = now < Number(at) + 15;
    if (!grad) {
      const net = amt - amt * fee / 10000n - amt * tax / 10000n; let out = net * Tk / (Q + net); const sellable = Tk - res; if (out > sellable) out = sellable;
      const gross = out * (Q + net) / (Tk - out + out); const back = gross - gross * (fee + tax) / 10000n;
      return { stage: 'curve', pairToken: lc(lt.pairToken), amountUnit: lc(lt.pairToken) === ethers.ZeroAddress ? 'BNB' : 'pairToken (ERC20, needs swap/approve first)', buyTokens: ethers.formatEther(out), approxSellBack: ethers.formatEther(back), launchedAt: Number(at), buyAllowed: !blocked, guard: blocked ? `NO BUY: within 15s snipe-tax window (${Number(at) + 15 - now}s left)` : 'ok' };
    }
    const key = await R.read(A.GENIUS, poolKeyI, 'poolKeyFor', [token]); const zf = lc(key.currency0) === ethers.ZeroAddress;
    const r = await R.call('eth_call', [{ to: A.CL_QUOTER, data: clqI.encodeFunctionData('quoteExactInputSingle', [{ poolKey: key, zeroForOne: zf, exactAmount: amt, hookData: '0x' }]) }, 'latest']);
    const [out] = clqI.decodeFunctionResult('quoteExactInputSingle', r);
    return { stage: 'infinity', buyTokens: ethers.formatEther(out), buyAllowed: !blocked };
  }
  throw new Error('platform: four|openfour|flap|genius');
}

if (process.argv[2] === 'quote') { console.log(JSON.stringify(await quote(process.argv[3], process.argv[4], process.argv[5] || '0.01'), null, 1)); process.exit(0); }

// ---------------- direct-DEX launches ----------------
// PancakeSwap V2 PairCreated where one side is WBNB / NVDAB / USDT and the other token was minted in the last ~15 min
// and did NOT come from a known launchpad -> emit platform 'dex' so live.mjs can heat-watch it (fast-rise queue).
const PCS_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
const T_PAIR = '0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9';
export const DEX_QUOTES = { '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': 'WBNB', '0x02fca66c1d1afb4e2a7884261eb00f63598a7436': 'NVDAB', '0x55d398326f99059ff775485246999027b3197955': 'USDT', ...Object.fromEntries([...STOCK_QUOTES].filter(([a]) => a !== '0x02fca66c1d1afb4e2a7884261eb00f63598a7436')) };   // + every tokenized-stock quote (ANTB, QQQB …)
const ZERO32T = ethers.zeroPadValue('0x', 32), TRANSFER_T = ev(erc20, 'Transfer');
async function handlePairs(logs, blockTs, head) {
  const jobs = [];
  for (const l of logs) {
    try {
      const a = lc('0x' + l.topics[1].slice(26)), b = lc('0x' + l.topics[2].slice(26)); const pair = lc('0x' + l.data.slice(26, 66));
      const qa = DEX_QUOTES[a] ? a : DEX_QUOTES[b] ? b : null; if (!qa) continue;
      const tok = qa === a ? b : a; if (DEX_QUOTES[tok] || LP.has(tok)) continue;
      jobs.push(async () => {
        // fresh token? its mint (Transfer from 0x0) must be within ~2000 blocks before the pair
        const bn = Number(l.blockNumber);
        // span was bn-2000..bn = 2001 blocks, above every node's logRange (2000) -> "no rpc can serve" + recursive split
        const mint = await R.getLogs({ address: tok, topics: [TRANSFER_T, ZERO32T] }, Math.max(0, bn - 1999), bn, 200, Date.now() + 2000).catch(() => null);
        if (!mint || !mint.length) { counts['dex:skip-old'] = (counts['dex:skip-old'] || 0) + 1; return; }
        const m = await erc(tok); const tx = await R.call('eth_getTransactionByHash', [l.transactionHash]).catch(() => null);
        LP.add(tok);
        emit({ platform: 'dex', mode: `pcs-v2:${DEX_QUOTES[qa].toLowerCase()}`, token: tok, ...m, creator: tx?.from ? lc(tx.from) : null, blockTime: blockTs(l.blockNumber), agentOnly: false, perWalletCap: null, quote: qa === '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c' ? 'bnb' : qa, pair, direct: true, mintBlock: Number(mint[0].blockNumber), canTrade: 'ft(pancake-v2)', block: l.blockNumber });
      });
    } catch (e) { errlog('pair ' + l.transactionHash, e); }
  }
  await mapLimit(jobs, 6, (fn) => fn().catch((e) => errlog('pair-job', e)));
}

const bg = new Set();
const bgRun = (p) => { const q = Promise.resolve(p).catch((e) => errlog('bg', e)); bg.add(q); q.finally(() => bg.delete(q)); };
const withTimeout = (p, ms, label) => new Promise((res, rej) => {
  const t = setTimeout(() => rej(Object.assign(new Error(label + ' timeout'), { name: 'AbortError' })), ms);
  Promise.resolve(p).then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
});
// serialize pair mint lookups so catch-up cannot start many handlePairs at once
let pairChain = Promise.resolve();
const enqueuePairs = (logs, blockTs, head) => {
  if (!logs?.length) return;
  pairChain = pairChain.then(() => handlePairs(logs, blockTs, head)).catch((e) => errlog('bg-pairs', e));
};

// ---------------- main loop ----------------
// 2026-11-14: one 12-address/16-topic filter was rejected by free nodes ("A maximum of 10 addresses", "exceed max addresses or
// topics per search position") -> split into small per-venue filters fetched in parallel; the batch only advances if ALL succeed.
const FILTERS = [
  { address: [A.TM2, A.OPENFOUR, A.GENIUS, A.GANG_NEW], topics: [[T.tm2, T.of, T.gen, T.gangNew]] },
  { address: [A.GANG_OLD, ...GANG_PADS], topics: [[T.gangV2, T.gangV3, T.gangOld]] },
  { address: A.FLAP, topics: [[T.fCreated, T.fVer, T.fQuote, T.fTax, T.fATax, T.fNft, T.fMax, T.fMig, T.fExt]] },
];
const PAIR_FILTER = { address: PCS_FACTORY, topics: [T_PAIR] };
// preload launchpad tokens from the recent detector output (last ~12 MB ≈ several days)
try { const stt = fs.statSync(OUT); const n = Math.min(stt.size, 12 << 20); const b = Buffer.alloc(n); const fd = fs.openSync(OUT, 'r'); fs.readSync(fd, b, 0, n, stt.size - n); fs.closeSync(fd);
  for (const l of b.toString().split('\n').slice(1)) { try { const r = JSON.parse(l); if (r.token && r.platform !== 'dex') LP.add(lc(r.token)); } catch {} } } catch {}
const BACK = Number(process.env.BACKFILL_BLOCKS || 0);
let head = parseInt(await R.call('eth_blockNumber'), 16);
if (!state.last || BACK) state.last = head - (BACK || 1);
let lastHeadTs = { n: head, ts: Math.floor(Date.now() / 1000) };
const blockTs = (n) => lastHeadTs.ts - Math.round((lastHeadTs.n - n) * 0.45);
log('detector start head', head, 'from', state.last + 1, 'launchpad tokens preloaded', LP.size);
await pollFlapAgent(!state.flapAgentSeen.length).then((r) => log('flap agent markets', r)).catch((e) => errlog('flapAgent', e));
let tick = 0, okRounds = 0, lagBlk = 0;
const ewma = (prev, x, a = 0.2) => (prev == null ? x : prev * (1 - a) + x * a);
const timing = { last: null, ewma: {} };
const STALL_LOG = DIR + 'detect_stalls.jsonl', HB = DIR + 'detect_heartbeat.json', HB_W = DIR + 'detect_hb_worker';
let lastClock = Date.now(), lastJump = null, elDelayEwma = 0, clockJumps = 0;
function workerAgeMs() { try { return Date.now() - Number(fs.readFileSync(HB_W, 'utf8')); } catch { return null; } }
function recordClock(src) {
  const now = Date.now(); const gap = now - lastClock; lastClock = now;
  if (gap > 4000) {
    clockJumps++;
    lastJump = { at: new Date().toISOString(), src, gapMs: gap, last: state.last, head, lagBlk: Math.max(0, (head || 0) - (state.last || 0)), bgPending: bg.size, workerAgeMs: workerAgeMs() };
    try { fs.appendFileSync(STALL_LOG, JSON.stringify(lastJump) + '\n'); } catch {}
    log('CLOCK-JUMP', src, gap + 'ms', 'last', state.last, 'head', head, 'bg', bg.size, 'workerAgeMs', lastJump.workerAgeMs);
  }
  return gap;
}
try {
  const w = new Worker('import fs from "node:fs"; const f = process.env.HB_W; setInterval(() => { try { fs.writeFileSync(f, String(Date.now())); } catch {} }, 1000);', { eval: true, type: 'module', env: { ...process.env, HB_W } });
  w.on('error', (e) => errlog('hb-worker', e)); w.unref();
} catch (e) { errlog('hb-worker-start', e); }
setInterval(() => {
  const gap = recordClock('interval');
  const el = Math.max(0, gap - 1000);
  elDelayEwma = elDelayEwma ? elDelayEwma * 0.8 + el * 0.2 : el;
  const payload = JSON.stringify({ at: new Date().toISOString(), last: state.last, head, lag: (head || 0) - (state.last || 0), bgPending: bg.size, elDelay: Math.round(el), ewmaEl: Math.round(elDelayEwma), clockJumps, lastJump });
  fs.promises.writeFile(HB, payload).catch(() => {});
}, 1000).unref();
const writeStatus = () => { const body = JSON.stringify({ at: new Date().toISOString(), head, last: state.last, lag: head - state.last, okRounds, counts, timing, bgPending: bg.size, elDelay: Math.round(elDelayEwma), clockJumps, lastJump, rpc: R.stats(), nodereal: R.cuStats(), cand: Object.values(state.cand).filter((c) => c.n >= 2).length }, null, 1); fs.promises.writeFile(STATUS, body).catch(() => {}); };
const WINDOW = 80;           // was 600 — a failed/slow round discarded the whole window
const CHUNK = 40;
const SLICE_MS = 2500;       // spend at most this long catching up before yielding
const GETLOGS_MS = 5000;
for (;;) {
  const tLoop = Date.now(); let tLogs = 0, tBatch = 0, tPairs = 0, nLogs = 0, nPairs = 0, emit0 = emittedN, loopErr = null, slices = 0;
  const jumped = recordClock('loop') > 4000;
  try {
    head = parseInt(await R.call('eth_blockNumber', [], { budgetMs: 3000 }), 16); lastHeadTs = { n: head, ts: Math.floor(Date.now() / 1000) };
    const safe = head - 1;   // 1-block margin: other free nodes may be a block behind the fastest one
    lagBlk = Math.max(0, safe - state.last);
    const sliceUntil = Date.now() + (jumped || lagBlk > 200 ? 8000 : SLICE_MS);
    while (state.last < safe && Date.now() < sliceUntil) {
      const to = Math.min(safe, state.last + WINDOW);
      const ch = CHUNK;
      let t0 = Date.now();
      const deadline = Date.now() + GETLOGS_MS;
      const [lp, pairs] = await withTimeout(Promise.all([
        Promise.all(FILTERS.map((f) => R.getLogs(f, state.last + 1, to, ch, deadline))),
        R.getLogs(PAIR_FILTER, state.last + 1, to, ch, deadline),
      ]), GETLOGS_MS + 200, 'getLogs');
      tLogs += Date.now() - t0; nLogs += lp.flat().length; nPairs += (pairs || []).length;
      const logs = lp.flat().sort((x, y) => parseInt(x.blockNumber, 16) - parseInt(y.blockNumber, 16) || parseInt(x.logIndex, 16) - parseInt(y.logIndex, 16));
      t0 = Date.now(); await handleBatch(logs, blockTs); tBatch += Date.now() - t0;
      t0 = Date.now(); enqueuePairs(pairs, blockTs, head); tPairs += Date.now() - t0;   // one handlePairs chain, still does not block state.last
      state.last = to; save(); okRounds++; slices++;
    }
    lagBlk = Math.max(0, safe - state.last);
  } catch (e) { loopErr = String(e?.message || e).slice(0, 160); errlog('loop', e); }
  const loopMs = Date.now() - tLoop;
  timing.last = { loopMs, getLogs: tLogs, batch: tBatch, pairs: tPairs, nLogs, nPairs, emitted: emittedN - emit0, lagBlk, slices, bgPending: bg.size, err: loopErr };
  for (const [k, v] of Object.entries({ loopMs, getLogs: tLogs, batch: tBatch, pairs: tPairs })) timing.ewma[k] = Math.round(ewma(timing.ewma[k], v));
  tick++;
  if (tick % 10 === 0) bgRun(pollFlapAgent(false).catch((e) => errlog('flapAgent', e)));
  if (tick % 5 === 0 || loopMs > 2000 || loopErr || jumped) writeStatus();
  if (tick % 10 === 0 || loopMs > 2000 || jumped) log('tick', 'last', state.last, 'head', head, 'lagBlk', lagBlk, 'loopMs', loopMs, 'slices', slices, 'bg', bg.size, 'el', Math.round(elDelayEwma), jumped ? 'after-jump' : '');
  await new Promise((r) => setTimeout(r, lagBlk > 25 || jumped ? 50 : 3000));
}
