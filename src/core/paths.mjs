// Where code lives vs. where runtime data lives. All runtime files (state, logs, decisions, your settings,
// your encrypted wallet) go under DATA_DIR (default: <repo>/data). Nothing is written next to the code.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SRC_DIR = path.join(REPO_DIR, 'src');
export const CODE_MEME_DIR = path.join(SRC_DIR, 'meme') + path.sep;
export const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(REPO_DIR, 'data')) + path.sep;
export const MEME_DIR = path.join(DATA_DIR, 'meme') + path.sep;
export const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
export const WALLET_FILE = path.join(DATA_DIR, 'wallet.enc.json');
export const ENV_FILE = path.resolve(process.env.ENV_FILE || path.join(REPO_DIR, '.env'));
export const LOG_DIR = path.join(DATA_DIR, 'logs') + path.sep;

const SEED_DIR = path.join(CODE_MEME_DIR, 'seed');
const EMPTY_FILES = ['new_tokens.jsonl', 'fastgrad_queue.jsonl', 'fastgrad_decisions.jsonl', 'live_decisions.jsonl'];

// Create data folders and copy seed files (scoring dictionaries, default account list) the first time.
export function ensureData() {
  for (const d of [DATA_DIR, MEME_DIR, LOG_DIR, path.join(MEME_DIR, 'x_discovery_runtime'), path.join(MEME_DIR, 'push_inbox')]) fs.mkdirSync(d, { recursive: true });
  if (fs.existsSync(SEED_DIR)) for (const f of fs.readdirSync(SEED_DIR)) { const dst = path.join(MEME_DIR, f); if (!fs.existsSync(dst)) fs.copyFileSync(path.join(SEED_DIR, f), dst); }
  for (const f of EMPTY_FILES) { const p = path.join(MEME_DIR, f); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); }
  for (const f of ['posts_live.json', 'posts_seed.json']) { const p = path.join(MEME_DIR, f); if (!fs.existsSync(p)) fs.writeFileSync(p, '[]'); }
}
ensureData();
