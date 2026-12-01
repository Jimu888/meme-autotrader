#!/usr/bin/env bash
# 一键安装并启动（macOS / Linux / Windows 的 WSL）。默认模拟盘，不会花钱。
set -e
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then echo "没有找到 Node.js。请先安装 Node.js 20 或更新版本：https://nodejs.org"; exit 1; fi
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 20 ]; then echo "Node.js 版本太旧（$(node -v)），需要 20 或更新版本：https://nodejs.org"; exit 1; fi
[ -d node_modules/ethers ] || npm install --no-audit --no-fund
node scripts/setup.mjs || true
echo ""
echo "正在启动……启动后用浏览器打开 http://localhost:${DASHBOARD_PORT:-8787} （按 Ctrl+C 停止）"
exec node dashboard/server.mjs
