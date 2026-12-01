// Minimal .env loader (no dependency). Existing environment variables win. Values are never printed.
import fs from 'node:fs';
import { ENV_FILE } from './paths.mjs';

export function parseEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const t = line.trim(); if (!t || t.startsWith('#')) continue;
    const m = t.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/); if (!m) continue;
    let v = m[2].trim(); if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}
export function loadEnv(file = ENV_FILE) {
  try { const kv = parseEnv(fs.readFileSync(file, 'utf8')); for (const [k, v] of Object.entries(kv)) if (process.env[k] == null || process.env[k] === '') process.env[k] = v; } catch {}
}
// Update keys in .env (creates it with 0600 permissions). Empty value removes the key.
export function writeEnv(updates, file = ENV_FILE) {
  let lines = []; try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch {}
  const done = new Set();
  lines = lines.map((l) => { const m = l.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/); if (m && m[1] in updates) { done.add(m[1]); const v = updates[m[1]]; return v === '' || v == null ? null : `${m[1]}=${JSON.stringify(String(v))}`; } return l; }).filter((l) => l !== null);
  for (const [k, v] of Object.entries(updates)) if (!done.has(k) && v !== '' && v != null) lines.push(`${k}=${JSON.stringify(String(v))}`);
  fs.writeFileSync(file, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  for (const [k, v] of Object.entries(updates)) { if (v === '' || v == null) delete process.env[k]; else process.env[k] = String(v); }
}
loadEnv();
