#!/usr/bin/env node
// 自检（不联网交易、不花钱）：在临时目录里检查设置、模拟盘钱包、本地加密钱包签名、X 帖子入库。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mat-selftest-'));
process.env.DATA_DIR = tmp; process.env.ENV_FILE = path.join(tmp, '.env');
let fail = 0; const t = async (name, fn) => { try { await fn(); console.log('✅', name); } catch (e) { fail++; console.log('❌', name, '-', e.message); } };
const assert = (c, m) => { if (!c) throw new Error(m || 'assert'); };
const { settings, saveSettings } = await import('../src/core/settings.mjs');
const W = await import('../src/core/wallet.mjs');
const { ethers } = await import('ethers');
await t('默认是模拟盘、额度很小', () => { const s = settings(); assert(s.mode === 'paper'); assert(s.risk.base_cap_bnb <= 0.05); });
await t('没有确认就不能开真实交易', () => { saveSettings({ mode: 'real' }); assert(settings().mode === 'paper', '应仍为 paper'); });
await t('模拟盘钱包：预演通过、绝不发送', async () => { const b = W.makeBaw(W.mainWallet()); const pre = await b(['contract-call', 'preview', '--from', W.PAPER_ADDRESS, '--to', W.PAPER_ADDRESS, '--value', '0', '--inputData', '0x']); assert(pre.requestId); let threw = false; try { await b(['contract-call', 'execute', '--requestId', pre.requestId]); } catch { threw = true; } assert(threw, 'execute 应该被拒绝'); });
await t('本地加密钱包：创建、密码校验、EIP-712 签名（不广播）', async () => {
  const r = await W.createLocalWallet('selftest-password-1'); assert(ethers.isAddress(r.address)); assert(await W.checkLocalPassword('selftest-password-1')); assert(!(await W.checkLocalPassword('wrong-password')));
  const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'wallet.enc.json'), 'utf8')); assert(raw.crypto || raw.Crypto, '应为加密 keystore');
  saveSettings({ wallet: { type: 'local', address: r.address }, mode: 'real', realConfirmedAt: new Date().toISOString() }); process.env.WALLET_PASSWORD = 'selftest-password-1';
  const b = W.makeBaw(W.mainWallet());
  const domain = { name: 'Test', version: '1', chainId: 56, verifyingContract: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c' };
  const types = { Permit: [{ name: 'owner', type: 'address' }, { name: 'value', type: 'uint256' }] }; const message = { owner: r.address, value: '1' };
  const td = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'version', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'verifyingContract', type: 'address' }], ...types }, primaryType: 'Permit', domain, message };
  const pre = await b(['sign-message', 'preview', '--message', JSON.stringify({ params: [r.address, JSON.stringify(td)] })]);
  const ex = await b(['sign-message', 'execute', '--requestId', pre.requestId]);
  assert(ethers.verifyTypedData(domain, types, message, ex.signature).toLowerCase() === r.address.toLowerCase(), '签名验签失败');
  saveSettings({ mode: 'paper' });
});
await t('X 帖子入库（TwittrAPI 事件格式）', () => {
  const ev = { event: 'tweet', id: '1', monitoredUserId: '902926941413453824', tweetId: '1999999999999999999', tweetCreatedAt: new Date().toISOString(), detectedAt: new Date().toISOString(),
    tweet: { id: '1999999999999999999', url: 'https://x.com/cz_binance/status/1999999999999999999', text: 'Build and stay SAFU', createdAt: new Date().toISOString(), lang: 'en', author: { id: '902926941413453824', username: 'cz_binance', name: 'CZ' }, counts: {}, media: [], replyTo: null, quoted: null, retweetOf: null } };
  const f = path.join(tmp, 'ev.json'); fs.writeFileSync(f, JSON.stringify(ev));
  const out = execFileSync(process.execPath, [new URL('../src/meme/ingest_pushed_post.mjs', import.meta.url).pathname, '--file=' + f], { env: { ...process.env } }).toString();
  const posts = JSON.parse(fs.readFileSync(path.join(tmp, 'meme', 'posts_live.json'), 'utf8')); assert(posts.some((p) => p.id === '1999999999999999999'), '帖子没进 posts_live：' + out.slice(0, 200));
});
fs.rmSync(tmp, { recursive: true, force: true });
await t('GANG 监控：默认只模拟、金额被上限压住、模拟时钱包强制为模拟盘', async () => {
  const G = await import('../src/unified/loader.mjs');
  saveSettings({ gang: { autoTrade: false, max_usdt_per_buy: 2 } });
  assert(G.gangSim(), 'autoTrade 关闭时应为模拟');
  const nm = G.getLegacy('gang_newmode'); assert(nm.autoBuy === false && nm.buyBNB <= 0.003, '持续打新应只提醒');
  const wg = G.getLegacy('watch_gang'); assert(wg.wallet === 'main' && wg.auto_trade.buy_levels.every((b) => b.usdt <= 2), '内盘进度金额应 ≤ 2U');
  const gf = G.getLegacy('gang_fair'); assert(gf.planA.usdt <= 2 && gf.killswitch.max_loss_usd <= 10, '打新金额/熔断应很小');
  process.env.WALLET_FORCE_PAPER = '1'; assert(W.walletType() === 'paper', '强制模拟钱包'); delete process.env.WALLET_FORCE_PAPER;
});
await t('交易路由模块可以加载（ft / route_guard）', async () => { await import('../src/route_guard.mjs'); let out = ''; try { execFileSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'ft.mjs')], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { out = String(e.stderr || '') + String(e.stdout || ''); } assert(out.includes('用法'), 'ft 没有正常加载'); });

// ---- 先手 V2 ----
await t('先手 V2：默认模拟盘、V2_AUTO_BUY 关闭、分数线 60/70/80、默认金额很小', async () => {
  const E = await import('../src/meme/v2_engine.mjs'); const c = E.loadV2Config();
  assert(c.mode === 'paper' && c.V2_AUTO_BUY === false, 'V2 应默认模拟');
  assert(c.thresholds.alertScore === 60 && c.thresholds.paperBuyScore === 70 && c.thresholds.strongBuyScore === 80);
  assert(c.autoBuy.score70to84Bnb <= 0.01 && c.autoBuy.score85PlusBnb <= 0.02, '默认金额应很小');
  assert(c.autoBuy.requireReviewPass === true, '必须先通过 X 复评');
  assert(c.gmgn.trendingMaxAgeHoursForBuy === 24, '热门榜只买 24 小时内');
});
await t('先手 V2：共振只加分，不能把 <70 抬到 70，过期/未激活不加分', async () => {
  const E = await import('../src/meme/v2_engine.mjs'); const c = E.loadV2Config();
  const base = { address: '0x' + '1'.repeat(40), symbol: 'TESTDOG', name: 'Test Dog', platform: 'flap', quote: 'WBNB', mcapUsd: 120000, liqUsd: 30000, vol1h: 60000, vol6h: 150000, vol24h: 300000, buys24: 800, sells24: 500, priceUsd: 0.0001 };
  const lo = { ...base, vol1h: 12000, vol6h: 30000, vol24h: 60000, buys24: 160 };
  const a = E.scoreTokenV2(lo, c); const b = E.scoreTokenV2({ ...lo, resonance: { active: true, stale: false, wallets: 16 } }, c);
  assert(b.score === a.score + 3, `低分应 +3：${a.score} -> ${b.score}`);
  const hi = { ...base, vol1h: 240000, vol6h: 600000, vol24h: 1200000, buys24: 3200 };
  const c0 = E.scoreTokenV2(hi, c); const c1 = E.scoreTokenV2({ ...hi, resonance: { active: true, stale: false, wallets: 20 } }, c);
  assert(c0.score < 70 && c0.score + 3 >= 70, `测试样本应为 67-69：${c0.score}`);
  assert(c1.score === 69, `不能抬过 70：${c1.score}`);
  const st = E.scoreTokenV2({ ...lo, resonance: { active: true, stale: true, wallets: 16 } }, c); assert(st.score === a.score, '过期共振不加分');
  // 85 boundary
  const rc = c.resonance; assert(rc.cannotLiftTo85 !== false && rc.windowMinutes === 15 && rc.minDistinctWallets === 15 && rc.validMinutesAfterHit === 60);
});
await t('先手 V2：没通过 X 复评不能买；复评记录可写入和读取', async () => {
  const R = await import('../src/meme/v2_review.mjs');
  const tok = '0x' + '2'.repeat(40);
  assert(R.latestReview(tok) === null);
  let out = execFileSync(process.execPath, [new URL('../src/meme/v2_autobuy.mjs', import.meta.url).pathname, '--token', tok, '--score', '75', '--symbol', 'T'], { env: process.env }).toString();
  assert(out.includes('x_review_missing'), '未复评应跳过：' + out.slice(0, 200));
  R.recordReview(tok, 'fail', null, 'selftest');
  out = execFileSync(process.execPath, [new URL('../src/meme/v2_autobuy.mjs', import.meta.url).pathname, '--token', tok, '--score', '75', '--symbol', 'T'], { env: process.env }).toString();
  assert(out.includes('x_review_fail'), '复评不过应跳过：' + out.slice(0, 200));
  R.recordReview(tok, 'pass', 75, 'selftest');
  assert(R.latestReview(tok).verdict === 'pass');
});
await t('先手 V2：模拟盘钱包不签名、不发送', async () => {
  const W = await import('../src/meme/v2_wallet.mjs');
  assert(W.isPaperV2() === true, '默认应为模拟盘');
  assert(W.v2Wallet().kind === 'paper');
  let threw = false; try { await W.v2Send({ to: W.v2Wallet().address, data: '0x', value: 0n }); } catch { threw = true; }
  assert(threw, '模拟盘发送应被拒绝');
});
await t('先手 V2：早期共振提醒默认开启、只提醒、4 个钱包 / 1万-10万美元 / 24 小时', async () => {
  const E = await import('../src/meme/v2_engine.mjs'); const c = E.loadV2Config();
  const er = c.earlyResonance; assert(er && er.enabled === true && er.alertOnly === true, '早期共振应默认开启且只提醒');
  assert(er.minDistinctWallets === 4 && er.windowMinutes === 15 && er.minMcapUsd === 10000 && er.maxMcapUsd === 100000 && er.maxAgeHours === 24);
  const M = await import('../src/meme/early_resonance.mjs');
  assert(typeof M.runEarlyResonance === 'function' && M.DEFAULTS.alertOnly === true);
  const ER = M.createEarlyResonance({ sources: { readEvents: () => [] } });
  const r = await ER.run(c); assert(r === null || Array.isArray(r.emitted), '空事件不应报错');
});
console.log(fail ? `\n${fail} 项失败` : '\n全部通过'); process.exitCode = fail ? 1 : 0;
