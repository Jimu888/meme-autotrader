#!/usr/bin/env node
// 命令行安装助手：建数据目录、复制 .env 模板、跑体检，然后提示打开看板完成新手引导。
// 密钥、钱包都在看板网页里填（只在本机），这里不会询问也不会打印任何密钥。
import fs from 'node:fs';
import path from 'node:path';
import { REPO_DIR, ENV_FILE, ensureData } from '../src/core/paths.mjs';
ensureData();
if (!fs.existsSync(ENV_FILE)) { fs.copyFileSync(path.join(REPO_DIR, '.env.example'), ENV_FILE); fs.chmodSync(ENV_FILE, 0o600); console.log('已创建 .env（空白模板，权限 600）'); }
console.log('数据目录已就绪：data/');
await import('./doctor.mjs');
const port = process.env.DASHBOARD_PORT || 8787;
console.log(`\n下一步：运行  npm start  然后用浏览器打开  http://localhost:${port}  按新手引导设置（默认模拟盘，不会花钱）。`);
