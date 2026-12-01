// Wallet adapter. Every trading module talks to the wallet through makeBaw(W)(args), a tiny command
// interface (originally the Binance Agentic Wallet CLI "baw"). Three backends:
//   paper   – no keys at all. Previews always "pass", nothing is ever signed or sent (default).
//   local   – your own burner wallet, private key stored ONLY on this computer, encrypted with your
//             password (standard Ethereum keystore, data/wallet.enc.json). Signs and broadcasts itself.
//   binance – Binance Agentic Wallet CLI (`baw`), you log in yourself; keys stay inside Binance.
// Private keys / passwords are never logged, printed, or sent anywhere except signed transactions to BSC RPC nodes.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { ethers } from 'ethers';
import './env.mjs';
import { WALLET_FILE } from './paths.mjs';
import { settings } from './settings.mjs';

export const PAPER_ADDRESS = '0x000000000000000000000000000000000000dEaD';
const RPCS = ['https://bsc-rpc.publicnode.com', 'https://bsc.publicnode.com', 'https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io', 'https://rpc-bsc.48.club'];
const provs = () => [...(process.env.BSC_RPC_PRIVATE ? [process.env.BSC_RPC_PRIVATE] : []), ...RPCS].map((u) => { const fr = new ethers.FetchRequest(u); fr.timeout = 8000; return new ethers.JsonRpcProvider(fr, 56, { staticNetwork: true }); });
let P = null; const pv = () => (P ||= provs());
async function any(fn) { let last; for (const p of pv()) { try { return await fn(p); } catch (e) { last = e; if (e?.code === 'CALL_EXCEPTION' || /revert/i.test(String(e?.message))) throw e; } } throw last; }

export function walletType() {
  const s = settings();
  if (process.env.WALLET_FORCE_PAPER === '1') return 'paper';   // set by the dashboard for simulation / alert-only processes
  if (s.mode !== 'real') return 'paper';
  return s.wallet?.type === 'binance' ? 'binance' : s.wallet?.type === 'local' ? 'local' : 'paper';
}
export function walletAddress() {
  const s = settings();
  if (s.wallet?.type === 'local') { try { return ethers.getAddress('0x' + JSON.parse(fs.readFileSync(WALLET_FILE, 'utf8')).address.replace(/^0x/, '')); } catch {} }
  if (s.wallet?.address && ethers.isAddress(s.wallet.address)) return ethers.getAddress(s.wallet.address);
  return PAPER_ADDRESS;
}
// Wallet descriptor used by the trading code (replaces the hard-coded wallet table of the original setup).
export function mainWallet() { return { name: 'main', address: walletAddress(), home: process.env.BAW_HOME || process.env.HOME, type: walletType() }; }

// ---------- local keystore ----------
export async function createLocalWallet(password, privateKey = null) {
  if (!password || String(password).length < 8) throw new Error('钱包密码至少 8 位');
  const w = privateKey ? new ethers.Wallet(String(privateKey).trim().startsWith('0x') ? String(privateKey).trim() : '0x' + String(privateKey).trim()) : ethers.Wallet.createRandom();
  const json = await w.encrypt(String(password));
  fs.writeFileSync(WALLET_FILE, json, { mode: 0o600 }); try { fs.chmodSync(WALLET_FILE, 0o600); } catch {}
  return { address: w.address, mnemonic: privateKey ? null : w.mnemonic?.phrase || null };
}
export const hasLocalWallet = () => fs.existsSync(WALLET_FILE);
let unlocked = null;
async function localSigner() {
  if (unlocked) return unlocked;
  const pw = process.env.WALLET_PASSWORD; if (!pw) throw new Error('本地钱包未解锁（看板里输入钱包密码，或在 .env 设置 WALLET_PASSWORD）');
  const w = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(WALLET_FILE, 'utf8'), pw);
  unlocked = w; return w;
}
export async function checkLocalPassword(pw) { try { await ethers.Wallet.fromEncryptedJson(fs.readFileSync(WALLET_FILE, 'utf8'), pw); return true; } catch { return false; } }

const pending = new Map(); let seq = 0;
const arg = (a, k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
const newId = (p) => `${p}-${Date.now()}-${++seq}`;
let sendChain = Promise.resolve();   // one transaction at a time inside this process (nonce safety)

async function localCmd(args) {
  const [cmd, sub] = args;
  if (cmd === 'wallet' && sub === 'status') { if (!hasLocalWallet()) return { text: 'not logged in (no local wallet)' }; try { const w = await localSigner(); return { text: `logged in ${w.address}` }; } catch { return { text: 'not logged in (locked)' }; } }
  if (cmd === 'contract-call' && sub === 'preview') {
    const tx = { from: arg(args, '--from'), to: arg(args, '--to'), value: BigInt(arg(args, '--value') || '0'), data: arg(args, '--inputData') || '0x' };
    const gl = arg(args, '--gasLimit');
    let code = '000000000', gas = gl ? BigInt(gl) : null, err = null;
    try { await any((p) => p.call(tx)); if (!gas) gas = (await any((p) => p.estimateGas(tx))) * 13n / 10n; } catch (e) { code = 'REVERT'; err = String(e?.shortMessage || e?.message || e).slice(0, 200); }
    const id = newId('local'); pending.set(id, { ...tx, gasLimit: gas || 800000n });
    return { requestId: id, requireConfirmation: false, simulationResult: { simulationCode: code, message: err }, risks: { riskDetails: [] } };
  }
  if (cmd === 'contract-call' && sub === 'execute') {
    const tx = pending.get(arg(args, '--requestId')); if (!tx) throw new Error('未知 requestId'); pending.delete(arg(args, '--requestId'));
    const run = async () => {
      const w = await localSigner();
      if (tx.from && tx.from.toLowerCase() !== w.address.toLowerCase()) throw new Error('from 与本地钱包地址不一致');
      const [nonce, fee] = await Promise.all([any((p) => p.getTransactionCount(w.address, 'pending')), any((p) => p.getFeeData())]);
      const gasPrice = (fee.gasPrice || ethers.parseUnits('0.1', 'gwei')) * 12n / 10n;
      const raw = await w.signTransaction({ to: tx.to, value: tx.value, data: tx.data, gasLimit: tx.gasLimit, gasPrice, nonce, chainId: 56, type: 0 });
      const hash = ethers.keccak256(raw);
      const res = await Promise.allSettled(pv().map((p) => p.send('eth_sendRawTransaction', [raw])));
      if (!res.some((r) => r.status === 'fulfilled') && !res.some((r) => /known|already/i.test(String(r.reason?.message)))) throw new Error('广播失败：' + String(res[0]?.reason?.shortMessage || res[0]?.reason?.message).slice(0, 160));
      return { txHash: hash, status: 'SUBMITTED', nonce };
    };
    const p = sendChain.then(run, run); sendChain = p.catch(() => {}); return p;
  }
  if (cmd === 'sign-message' && sub === 'preview') {
    const msg = JSON.parse(arg(args, '--message')); const td = JSON.parse(msg.params[1]);
    const id = newId('sig'); pending.set(id, td); return { requestId: id, requireConfirmation: false, parsedMessage: td.message, risks: { riskDetails: [] } };
  }
  if (cmd === 'sign-message' && sub === 'execute') {
    const td = pending.get(arg(args, '--requestId')); if (!td) throw new Error('未知 requestId'); pending.delete(arg(args, '--requestId'));
    const w = await localSigner(); const types = { ...td.types }; delete types.EIP712Domain;
    return { status: 'COMPLETED', signature: await w.signTypedData(td.domain, types, td.message) };
  }
  if (cmd === 'market-order') throw new Error('本地钱包不支持聚合器市价单（会自动改走 PancakeSwap 直连路线）');
  throw new Error('本地钱包不支持的命令 ' + args.slice(0, 2).join(' '));
}

function paperCmd(args) {
  const [cmd, sub] = args;
  if (cmd === 'wallet' && sub === 'status') return { text: 'logged in (paper mode, simulated)' };
  if (sub === 'preview') return { requestId: newId('paper'), requireConfirmation: false, simulationResult: { simulationCode: '000000000' }, risks: { riskDetails: [] }, paper: true, parsedMessage: (() => { try { return JSON.parse(JSON.parse(arg(args, '--message')).params[1]).message; } catch { return undefined; } })() };
  if (cmd === 'market-order') throw new Error('模拟盘不调用聚合器');
  throw new Error('模拟盘不会签名或发送任何交易');
}

function bawCli(args, W, timeout) {
  return new Promise((res, rej) => {
    execFile(process.env.BAW_BIN || 'baw', ['--json', ...args], { timeout, maxBuffer: 4 << 20, env: { ...process.env, ...(process.env.BAW_HOME ? { HOME: process.env.BAW_HOME } : {}) } }, (err, out, se) => {
      let j = null; try { j = JSON.parse(String(out || '').trim()); } catch {}
      if (j && j.success === false) return rej(Object.assign(new Error(`${j.error?.name || j.error?.code}: ${j.error?.message || ''}`), { baw: j }));
      if (err && !j) return rej(new Error(String(se || err.message).slice(0, 300)));
      res(j?.data ?? j);
    });
  });
}

// Drop-in replacement of the original makeBaw(W).
export function makeBaw(W) {
  return async function baw(args, timeout = 90_000) {
    const t = walletType();
    if (t === 'paper') return paperCmd(args);
    if (t === 'local') return localCmd(args);
    return bawCli(args, W, timeout);
  };
}
// Text like `baw wallet status` (contains "logged in" / "not logged in").
export async function walletStatusText() {
  const t = walletType();
  if (t === 'paper') return 'logged in (paper mode)';
  if (t === 'local') return (await localCmd(['wallet', 'status'])).text;
  return new Promise((res) => execFile(process.env.BAW_BIN || 'baw', ['wallet', 'status'], { timeout: 20000, env: { ...process.env, ...(process.env.BAW_HOME ? { HOME: process.env.BAW_HOME } : {}) } }, (e, o) => res(String(o || ''))));
}
