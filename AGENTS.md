# AGENTS.md — 给 AI 助手的上手说明

You are an AI agent helping a (likely non-technical) user install and run this repository. Talk to the user in their language (Chinese by default), in short, plain sentences. Follow every rule below.

## Hard safety rules (never break these)
1. **Never ask the user to paste a private key, seed phrase/mnemonic, wallet password, or API key into the chat.** All secrets are entered by the user directly in the local dashboard (http://localhost:8787) or typed by the user into `.env` themselves. If the user pastes one into chat anyway, tell them to treat it as leaked: create a new key / move funds to a new wallet.
2. **Never print, cat, log, upload, or commit** `.env`, `data/` (contains `auth.json`, `settings.json`, `wallet.enc.json`, logs and trade history). Do not run `cat .env`. To check whether a key exists, use `npm run doctor` (prints ✅/❌ only).
3. **Keep paper mode** (`mode: "paper"`) until the user explicitly says they want real trading **and** has watched paper results. Real trading is enabled only by the user in the dashboard (Settings → 真实交易开关, confirmation phrase `我已了解风险`). Do not edit `data/settings.json` to set `mode: "real"` yourself.
4. Recommend a **new burner wallet** with a small amount of BNB. Never suggest using a main wallet. Never raise the user's risk limits unless they ask, and warn when they do.
5. Do not expose the dashboard to the public internet (keep `DASHBOARD_HOST=127.0.0.1`; on a remote server use `ssh -L 8787:localhost:8787`).
6. This is not financial advice. Say so when the user asks "will it make money".

## What this repo is
BNB Chain meme-coin automation: new-token scanner (Flap / four.meme / GANG / PancakeSwap) → X-post matching (TwittrAPI) → scoring → buys; AI review of fast-graduating tokens (OpenAI, optional); smart-money/KOL bonus; take-profit / stop-loss; web dashboard with a setup wizard. One process (`dashboard/server.mjs`) serves the dashboard and supervises the workers.

| worker | file | role |
|---|---|---|
| detect | `src/meme/detect.mjs` | scans new tokens → `data/meme/new_tokens.jsonl` |
| live | `src/meme/live.mjs` (`--dry` in paper mode) | scoring, buys/sells, TP/SL |
| fastgrad | `src/meme/fastgrad_ai_review.mjs --live` | AI review → `data/meme/fastgrad_decisions.jsonl` |
| xpoll | `src/x/x_poll.mjs` | TwittrAPI pull API → `ingest_pushed_post.mjs` → `data/meme/posts_live.json` |
| kol | `src/meme/kol_watch.mjs` | smart-money early-buy detection |
| v2monitor / v2tp | `src/meme/v2_monitor.mjs`, `src/meme/v2_tp_watch.mjs` | 先手 V2: three-channel radar + hard filter + five-dimension score (+GMGN health, +resonance bonus) → alerts ≥60 into `data/meme/v2_review_queue.jsonl`; TP/SL watcher (2.0x → recover half principal, 0.3x → stop-loss). Never buys by itself. |
| gangwatch / gangfair / gangnew / gangnewpad | `src/watch_gang.mjs`, `src/gang_fair.mjs`, `src/gang_newmode.mjs`, `src/gang_newpad.mjs` | optional GANG watchers; only run when switched on (`settings.strategies.gang*`); started with `--dry` + `WALLET_FORCE_PAPER=1` (cannot sign) unless mode=real **and** `settings.gang.autoTrade=true`. Rules in `data/gang/*.json`, logs `data/logs/gang*.log`, events `data/gang/*.jsonl` |

## Onboarding checklist (do these in order)
1. **Prerequisites**: `node -v` must be ≥ 20. If missing, guide the user to https://nodejs.org (LTS) or `nvm`. On Windows, set up WSL first (https://learn.microsoft.com/windows/wsl/install) and run everything inside WSL. `git` is needed to clone.
2. **Install**: in the repo folder run `npm install` then `npm run setup` (creates `data/` and an empty `.env` with mode 600, runs the doctor). Run `npm test` — all self-tests must pass (offline, no funds needed).
3. **Start**: `npm start` (or `./start.sh`). Expect the log line `看板已启动：http://127.0.0.1:8787`. If port 8787 is busy, set `DASHBOARD_PORT` in `.env`.
4. **Wizard** (user does it in the browser; you explain each step):
   - Step 1: read risk notice, set dashboard password (≥ 8 chars).
   - Step 2: TwittrAPI key — user signs up at https://app.twittrapi.com, copies the API key, pastes it **into the dashboard**, then enables a Monitors plan (free plan = 1 account, ~60 s delivery). Afterwards, in the "X 监控账号" tab, click "同步到 TwittrAPI" for the account(s) to watch (free plan: just `cz_binance`).
   - Step 3: OpenAI key (optional) — https://platform.openai.com/api-keys + a small billing balance. Without it, hot-token review only logs (unless the user ticks rule-only organic buys).
   - Step 4: wallet — recommend "A. 先不连" for the first days. Later "B. 新建本地小号钱包": the mnemonic is shown once in the browser — tell the user to write it on paper, not screenshot, not share with you.
   - Step 5: strategies and limits — keep defaults (tiny) for beginners. GANG watchers are off by default; if the user wants them, tick them — they stay simulation/alert-only. Never turn on "GANG 自动交易" for the user; it needs their own confirmation phrase in the dashboard.
5. **Verify paper mode works** (within ~2 minutes of finishing the wizard):
   - `npm run doctor` → BSC node reachable, keys ✅.
   - Dashboard "总览": all five workers 运行中; "刚发现的新币" fills up within minutes; scanner lag stays small (a few blocks).
   - `tail -n 20 data/logs/live.log` shows `live 启动 DRY`; `data/logs/xpoll.log` shows no auth errors.
   - Decisions show up in "最近的决定" once a monitored account posts / a token fast-graduates. Most tokens are skipped — that is expected.
6. **Keep it running**: `docker compose up -d`, or `pm2 start dashboard/server.mjs --name meme && pm2 save && pm2 startup`. The computer must not sleep (a sleeping machine makes the scanner fall behind). Workers auto-restart 5 s after exiting.
7. **Real trading (only when the user asks)**: user connects/unlocks a burner wallet, funds it with a small amount of BNB on BSC, checks limits, then enables real mode in Settings with the confirmation phrase. Remind them of "⛔ 紧急停止买入" (creates `data/KILL`; exits still run) and "切回模拟盘".

8. **Wallet lists**: `data/meme/smart_wallets.json` and `kol_wallets.json` ship with a small sample (public third-party wallets). Tell the user they go stale and they may edit them. Never add the user's own wallet to them.

## Troubleshooting
- GANG watcher not shown on the home page → its switch is off (Settings → 策略与额度). Shown as "模拟 / 只提醒" → expected unless real mode and GANG 自动交易 are both on.
- `xpoll.log: TwittrAPI 密钥无效` → wrong key; user re-enters in dashboard. `TwittrAPI 402/limit` → Monitors plan not active or account limit reached.
- No posts arriving → account not synced to TwittrAPI ("X 监控账号" tab shows remote state), or the account has not posted.
- `fastgrad.log: OpenAI 401/429` → bad key / no billing balance / rate limit.
- Scanner lag growing → slow public RPC or the machine was asleep; it catches up automatically. Optionally set `BSC_RPC_PRIVATE`.
- `live.log: 钱包未就绪` in real mode → local wallet locked: unlock in Settings → 钱包.
- Forgot dashboard password → stop, delete `data/auth.json`, restart, set a new one.
- Reset everything (keeps code): stop, move `data/` away (after withdrawing funds from the local wallet!), restart.
- Logs: `data/logs/<worker>.log`, also in the dashboard "日志" tab. When sharing logs for help, check they contain no secrets (they should not).

## Changing code
Run `npm test` after changes. Keep paper mode the default, keep secrets out of logs, keep all writes under `DATA_DIR`. Buy sizes/caps must come from `data/settings.json` (`src/core/settings.mjs`), never hard-coded.


## 先手 V2 workflow (current main strategy)
1. `node src/meme/v2_review.mjs list` shows candidates scoring ≥ 60 that nobody reviewed yet.
2. For each candidate, review its X / social discussion (real community vs bots or vote farming) and check whether it is the same-name leader. Never buy on score alone.
3. Record the result: `node src/meme/v2_review.mjs pass <CA> <finalScore> "<reason>"` or `node src/meme/v2_review.mjs fail <CA> "<reason>"`.
4. `node src/meme/v2_review.mjs buy <CA>` buys only if the review passed and the final score is ≥ 70. In paper mode (default) this records a simulated buy only. Tokens from the GMGN trending list older than 24 h (or with unknown age) are alert-only.
5. Daily review: `node src/meme/v2_daily_review.mjs --days 1` (or `--days 7`). P&L is measured against each position's own buy cost; paper and real are separate.
6. Real V2 buys additionally need real mode in the dashboard, an unlocked wallet, and `"V2_AUTO_BUY": true` in `data/meme/v2_config.json`. Do not change these for the user.
7. GMGN is optional: `npm i -g gmgn-cli`, then the user configures their own GMGN API key with gmgn-cli. Never ask for or print that key.
8. Early resonance alerts (new tokens under $100K, alert only): `src/meme/early_resonance.mjs` runs inside the v2_monitor loop after the resonance poll. It reuses `resonance_events_bsc.json` and writes `data/meme/v2_early_resonance_alerts.jsonl` when >= 4 distinct smart-money/KOL wallets buy the same BSC token within 15 minutes, market cap is $10K-$100K, age <= 24h, and the basic checks pass (not a honeypot, tax <= 10%, image not reused >= 5 times, no same-name leader above $1M). Unknown liquidity on a launchpad curve is allowed. One alert per contract; same symbol with a different contract is suppressed for 6 hours. It never buys and does not change scoring, auto-buy or TP/SL.
9. When relaying early resonance alerts or high-potential watches: say what the token's narrative is (why it was issued, the story, meme or original post behind it); if no clear source is found, say so instead of guessing. Do not list routine safety details. Mention rat-trader or bundler share only when clearly high (about over 25%-30%), and still send the alert.
