// V2 wallet adapter (share edition).
// Replaces the original local private-key files with the package wallet layer (src/core/wallet.mjs):
//   paper   - default. Nothing is signed or sent. Simulated balances only.
//   local   - your own burner wallet, encrypted keystore (data/wallet.enc.json), unlocked with your password.
//   binance - Binance Agentic Wallet CLI (baw), you log in yourself.
// Private keys are never read from plain files, printed or logged.
import fs from 'node:fs';
import '../core/env.mjs';
import * as L from '../lib.mjs';
import { settings } from '../core/settings.mjs';
import { walletType, walletAddress, makeBaw, mainWallet, PAPER_ADDRESS } from '../core/wallet.mjs';

const { ethers } = L;

export function isPaperV2() { return walletType() === 'paper'; }

// Wallet used for V2 buys / exits. In paper mode the address is the paper placeholder.
export function v2Wallet() {
  const t = walletType();
  return { name: t === 'paper' ? 'paper' : 'main', kind: t, address: t === 'paper' ? PAPER_ADDRESS : walletAddress() };
}

export async function v2BnbBalanceWei(W) {
  if (W.kind === 'paper') {
    const v = Number(process.env.PAPER_BALANCE_BNB || settings().v2?.paperBalanceBnb || 1);
    return ethers.parseEther(String(v));
  }
  return L.bnbBal(W.address);
}

// Send a transaction through the configured wallet and wait for the receipt. Paper mode never sends.
export async function v2Send(tx) {
  if (isPaperV2()) throw new Error('paper_mode_never_sends');
  const baw = makeBaw(mainWallet());
  const pre = await baw(['contract-call', 'preview', '--from', walletAddress(), '--to', tx.to, '--value', (tx.value ?? 0n).toString(), '--inputData', tx.data || '0x', ...(tx.gasLimit ? ['--gasLimit', tx.gasLimit.toString()] : [])]);
  if (pre?.simulationResult?.simulationCode && pre.simulationResult.simulationCode !== '000000000') throw new Error('preview_reverted: ' + String(pre.simulationResult.message || '').slice(0, 120));
  const ex = await baw(['contract-call', 'execute', '--requestId', pre.requestId], 120_000);
  const hash = ex?.txHash || ex?.hash;
  if (!hash) throw new Error('no_tx_hash_from_wallet');
  return L.waitReceipt(hash);
}

// First line of a jsonl file containing needle (case-insensitive). Pure Node, no external tools needed.
export function findJsonlLine(file, needle) {
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const n = String(needle).toLowerCase();
    for (const line of txt.split('\n')) if (line && line.toLowerCase().includes(n)) return line;
  } catch {}
  return '';
}
