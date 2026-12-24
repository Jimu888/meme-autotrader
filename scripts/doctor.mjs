#!/usr/bin/env node
// 体检：检查环境、配置和网络。只显示“有/没有”，绝不打印任何密钥。
import fs from 'node:fs';
import '../src/core/env.mjs';
import { DATA_DIR, MEME_DIR, ENV_FILE, WALLET_FILE } from '../src/core/paths.mjs';
import { settings } from '../src/core/settings.mjs';
const ok = (b) => (b ? '✅' : '❌'); let bad = 0; const line = (good, text, hint = '') => { if (!good) bad++; console.log(`${ok(good)} ${text}${!good && hint ? '  → ' + hint : ''}`); };
const major = Number(process.versions.node.split('.')[0]);
line(major >= 20, `Node.js ${process.versions.node}`, '需要 Node.js 20 或更新版本：https://nodejs.org');
let ethersOk = false; try { await import('ethers'); ethersOk = true; } catch {}
line(ethersOk, '依赖已安装 (ethers)', '运行 npm install');
try { fs.accessSync(DATA_DIR, fs.constants.W_OK); line(true, '数据目录可写 ' + DATA_DIR.replace(process.cwd(), '.')); } catch { line(false, '数据目录可写', '检查文件夹权限'); }
const s = settings();
console.log(`ℹ️  模式：${s.mode === 'real' ? '真实交易' : '模拟盘'}   设置向导：${s.setupDone ? '已完成' : '未完成（打开看板完成）'}   钱包：${s.wallet?.type || 'none'}`);
line(fs.existsSync(ENV_FILE) || !!process.env.TWITTRAPI_API_KEY, '.env 文件', '首次运行看板会自动创建；也可以 cp .env.example .env');
line(!!process.env.TWITTRAPI_API_KEY, 'TwittrAPI 密钥（消息先手需要）', '看板 → 设置 → 接口密钥');
console.log(`${process.env.OPENAI_API_KEY ? '✅' : '⚪'} OpenAI 密钥（可选：热门币 AI 复评）`);
try { const { execFileSync } = await import('node:child_process'); execFileSync(process.env.GMGN_CLI || 'gmgn-cli', ['--version'], { stdio: 'ignore', timeout: 8000 }); console.log('✅ gmgn-cli（可选：先手 V2 的 GMGN 数据）'); } catch { console.log('⚪ gmgn-cli 未安装（可选：先手 V2 没有它也能运行，只是少了 GMGN 健康度和共振加分）'); }
if (s.wallet?.type === 'local') line(fs.existsSync(WALLET_FILE), '本地加密钱包文件', '看板 → 设置 → 钱包');
try { const r = await fetch('https://bsc-rpc.publicnode.com', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }), signal: AbortSignal.timeout(8000) }); const j = await r.json(); line(!!j.result, `BSC 公共节点可连接（最新区块 ${parseInt(j.result, 16)}）`); } catch (e) { line(false, 'BSC 公共节点可连接', '检查网络 / 代理'); }
try { const st = JSON.parse(fs.readFileSync(MEME_DIR + 'detect_status.json', 'utf8')); console.log(`ℹ️  新币扫描最近状态：${st.at}，落后 ${st.lag} 块`); } catch {}
console.log(bad ? `\n有 ${bad} 项需要处理。` : '\n一切正常。');
process.exitCode = bad ? 1 : 0;
