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
console.log(fail ? `\n${fail} 项失败` : '\n全部通过'); process.exitCode = fail ? 1 : 0;
