// 看板前端（无框架）。所有来自链上/网络的文字都用 textContent 显示，不拼 HTML。
'use strict';
const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'value') e.value = v; else if (k === 'checked') e.checked = !!v; else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return e;
}
async function api(path, data) {
  const opt = data === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'meme-autotrader' }, body: JSON.stringify(data) };
  const r = await fetch(path, opt); const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/login') { boot(); throw new Error(j.error || '请先登录'); }
  if (!r.ok) throw new Error(j.error || ('出错 ' + r.status)); return j;
}
const app = () => $('#app');
const msg = (el, text, cls = '') => { el.textContent = text; el.className = 'msg ' + cls; };
const fmtT = (iso) => { if (!iso) return '-'; const d = new Date(iso.replace?.(' ', 'T') || iso); return isNaN(d) ? String(iso) : d.toLocaleString('zh-CN', { hour12: false }); };
const short = (a) => (a && a.length > 14 ? a.slice(0, 6) + '…' + a.slice(-4) : a || '');
let S = null; let timer = null;

async function boot() {
  clearInterval(timer);
  const st = await api('/api/state');
  $('#nav').hidden = true;
  if (!st.hasPassword) return wizard(0);
  if (!st.authed) return loginView();
  S = await api('/api/settings'); badge();
  if (!S.setupDone) return wizard(1);
  $('#nav').hidden = false; tab('home');
}
function badge() { const b = $('#modeBadge'); if (!S) { b.textContent = ''; return; } const real = S.mode === 'real'; b.className = 'badge ' + (real ? 'real' : 'paper'); b.textContent = real ? '真实交易' : '模拟盘（不会花钱）'; }

function loginView() {
  const pw = h('input', { type: 'password', placeholder: '看板密码', autocomplete: 'current-password' }); const m = h('div', { class: 'msg' });
  const go = async () => { try { await api('/api/login', { password: pw.value }); boot(); } catch (e) { msg(m, e.message, 'bad'); } };
  pw.addEventListener('keydown', (e) => e.key === 'Enter' && go());
  app().replaceChildren(h('div', { class: 'card', style: 'max-width:420px;margin:40px auto' }, h('h2', {}, '登录看板'), pw, h('div', { style: 'margin-top:10px' }, h('button', { onclick: go }, '登录')), m));
}

// ---------------- setup wizard ----------------
const STEPS = ['风险提示与密码', 'X 帖子监控', 'AI 复评（可选）', '连接钱包', '策略与额度', '完成'];
function stepBar(i) { return h('div', { class: 'steps' }, STEPS.map((s, k) => h('span', { class: k === i ? 'on' : '' }, `${k + 1}. ${s}`))); }
function wizard(i) {
  const c = h('div', { class: 'card' }, stepBar(i)); app().replaceChildren(c);
  ({ 0: wPassword, 1: wX, 2: wAI, 3: wWallet, 4: wStrategy, 5: wDone })[i](c);
}
function nav(c, i, next) { c.append(h('div', { class: 'row', style: 'margin-top:16px' }, i > 1 ? h('button', { class: 'ghost', onclick: () => wizard(i - 1) }, '上一步') : h('span'), h('button', { onclick: next }, i === 4 ? '保存并启动（模拟盘）' : '下一步'))); }

function wPassword(c) {
  const ok = h('input', { type: 'checkbox' }); const pw = h('input', { type: 'password', placeholder: '至少 8 位', autocomplete: 'new-password' }); const pw2 = h('input', { type: 'password', placeholder: '再输一次' }); const m = h('div', { class: 'msg' });
  c.append(h('h2', {}, '欢迎！先看风险提示'),
    h('div', { class: 'danger-note' }, h('b', {}, '请认真读完：'), h('ul', {},
      h('li', {}, '这是自动买卖 Meme 币的程序。Meme 币涨跌极快，大多数会归零，你可能亏掉放进去的全部钱。'),
      h('li', {}, '本软件不构成投资建议，作者不对任何亏损负责。'),
      h('li', {}, '默认是“模拟盘”：只记录它会怎么买卖，不花一分钱。想用真钱必须你自己在设置里打开。'),
      h('li', {}, '真钱只用一个新建的“小号”钱包，里面只放你亏得起的少量 BNB。永远不要用主钱包。'),
      h('li', {}, '任何人（包括 AI 助手）向你要私钥或助记词，都不要给。'))),
    h('label', { class: 'chk' }, ok, '我已阅读并理解以上风险'),
    h('h3', {}, '设置看板密码'), h('p', { class: 'muted' }, '以后打开这个页面要输入它。只保存在你自己的电脑上（加密存储）。'), pw, h('div', { style: 'height:8px' }), pw2, m);
  c.append(h('div', { style: 'margin-top:14px' }, h('button', { onclick: async () => {
    if (!ok.checked) return msg(m, '请先勾选“我已阅读并理解以上风险”', 'bad');
    if (pw.value.length < 8) return msg(m, '密码至少 8 位', 'bad'); if (pw.value !== pw2.value) return msg(m, '两次输入不一样', 'bad');
    try { await api('/api/setup/password', { password: pw.value }); S = await api('/api/settings'); badge(); wizard(1); } catch (e) { msg(m, e.message, 'bad'); } } }, '下一步')));
}
function keyRow(name, placeholder, isSet) { const i = h('input', { type: 'password', placeholder: isSet ? '已保存（留空表示不改）' : placeholder, autocomplete: 'off' }); i.dataset.key = name; return i; }
function wX(c) {
  const k = keyRow('TWITTRAPI_API_KEY', '粘贴 TwittrAPI 密钥', S.keys.twittrapi); const m = h('div', { class: 'msg' });
  c.append(h('h2', {}, '第 2 步：X（推特）帖子监控'),
    h('p', {}, '“消息先手”要实时看到 CZ、何一、马斯克、币安等账号的新帖。我们用 TwittrAPI 的“账号监控”服务，它每隔几秒把新帖交给本程序，不需要你有服务器或公网地址。'),
    h('ol', {}, h('li', {}, '打开 ', h('a', { href: 'https://app.twittrapi.com', target: '_blank', rel: 'noopener' }, 'app.twittrapi.com'), ' 注册账号。'),
      h('li', {}, '在后台复制你的 API Key，粘贴到下面。'),
      h('li', {}, '在后台的 Monitors（监控）里开通套餐：免费版可监控 1 个账号（约 60 秒内送达）；想监控多个账号、更快（5 秒/1 秒）需付费。'),
      h('li', {}, '保存后，到看板的“X 监控账号”页，把想监控的账号同步过去。')),
    h('label', {}, 'TwittrAPI 密钥'), k, m,
    h('div', { class: 'note' }, '不想现在弄也可以直接下一步：消息先手会暂停，其他功能照常（热门币捕捉不依赖 X）。'));
  c.append(h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: async () => { try { if (k.value) await api('/api/keys', { TWITTRAPI_API_KEY: k.value }); const r = await api('/api/test/twittrapi', {}); msg(m, r.msg, r.ok ? 'ok' : 'bad'); } catch (e) { msg(m, e.message, 'bad'); } } }, '保存并测试')));
  nav(c, 1, async () => { try { if (k.value) await api('/api/keys', { TWITTRAPI_API_KEY: k.value }); S = await api('/api/settings'); wizard(2); } catch (e) { msg(m, e.message, 'bad'); } });
}
function wAI(c) {
  const k = keyRow('OPENAI_API_KEY', '粘贴 OpenAI 密钥（sk-…）', S.keys.openai); const base = h('input', { placeholder: '默认 https://api.openai.com/v1（用其他兼容服务才改）' }); const model = h('input', { value: S.ai.model }); const m = h('div', { class: 'msg' });
  const rule = h('input', { type: 'checkbox', checked: S.ai.ruleOnlyOrganicBuy });
  c.append(h('h2', {}, '第 3 步：AI 复评（可选，但推荐）'),
    h('p', {}, '“热门币捕捉”会把几分钟内冲满内盘的新币交给 AI 看一眼：是不是仿盘、刷量、假市值。AI 打分 70 以上，而且程序核验也通过，才会买。'),
    h('ol', {}, h('li', {}, '打开 ', h('a', { href: 'https://platform.openai.com/api-keys', target: '_blank', rel: 'noopener' }, 'platform.openai.com/api-keys'), ' 创建密钥，并在 Billing 里充一点余额（每个币大约几分钱）。'), h('li', {}, '粘贴到下面。')),
    h('label', {}, 'OpenAI 密钥'), k, h('label', {}, '模型'), model, h('label', {}, '接口地址（可选）'), base,
    h('label', { class: 'chk' }, rule, '没有 AI 时，允许只靠程序核验的“自然龙头通道”自动买（默认关闭）'), m,
    h('div', { class: 'note' }, '不填 AI 密钥：热门币捕捉只记录、不买（除非勾选上面这项）。'));
  const saveK = async () => { const up = {}; if (k.value) up.OPENAI_API_KEY = k.value; if (base.value) up.OPENAI_BASE_URL = base.value; if (Object.keys(up).length) await api('/api/keys', up); };
  c.append(h('div', { class: 'row' }, h('button', { class: 'ghost', onclick: async () => { try { await saveK(); const r = await api('/api/test/openai', {}); msg(m, r.msg, r.ok ? 'ok' : 'bad'); } catch (e) { msg(m, e.message, 'bad'); } } }, '保存并测试')));
  nav(c, 2, async () => { try { await saveK(); S = await api('/api/settings', { ai: { model: model.value || 'gpt-5.5', ruleOnlyOrganicBuy: rule.checked } }); wizard(3); } catch (e) { msg(m, e.message, 'bad'); } });
}
function wWallet(c) {
  const m = h('div', { class: 'msg' }); const box = h('div');
  const cur = S.wallet.type === 'local' ? `本地钱包 ${S.wallet.address}` : S.wallet.type === 'binance' ? `币安 Agentic Wallet ${S.wallet.address}` : '还没有连接钱包（只能模拟盘）';
  c.append(h('h2', {}, '第 4 步：连接钱包'), h('p', {}, '当前：', h('span', { class: 'mono' }, cur)),
    h('div', { class: 'danger-note' }, '钱包只在你自己电脑上使用。私钥绝不会发给任何人，也不要发给 AI 聊天助手。真钱一定用新建的小号钱包，只放少量 BNB（比如 0.05 BNB）。'),
    h('div', { class: 'row' },
      h('button', { class: 'ghost', onclick: () => pick('none') }, 'A. 先不连（只模拟）'),
      h('button', { class: 'ghost', onclick: () => pick('new') }, 'B. 新建本地小号钱包（推荐）'),
      h('button', { class: 'ghost', onclick: () => pick('import') }, 'C. 导入已有小号私钥'),
      h('button', { class: 'ghost', onclick: () => pick('binance') }, 'D. 币安 Agentic Wallet（进阶）')), box, m);
  function pick(t) {
    box.replaceChildren(); msg(m, '');
    if (t === 'none') { box.append(h('p', {}, '好的。程序会用模拟盘运行，以后随时可以在“设置”里连接钱包。'), h('button', { onclick: async () => { await api('/api/wallet/none', {}); S = await api('/api/settings'); msg(m, '已选择：先不连钱包', 'ok'); } }, '确定')); return; }
    if (t === 'binance') { const a = h('input', { placeholder: '你的币安 Agentic Wallet BSC 地址 0x…' });
      box.append(h('p', {}, '适合已经会用命令行的用户：先在这台电脑运行 ', h('code', {}, 'npm i -g @binance/agentic-wallet'), '，再按币安的说明用 ', h('code', {}, 'baw'), ' 登录你自己的钱包。私钥由币安托管，本程序只调用 baw 发交易。'), a,
        h('button', { onclick: async () => { try { await api('/api/wallet/binance', { address: a.value.trim() }); S = await api('/api/settings'); msg(m, '已保存', 'ok'); } catch (e) { msg(m, e.message, 'bad'); } } }, '保存')); return; }
    const pk = t === 'import' ? h('input', { type: 'password', placeholder: '小号钱包私钥（只保存在本机，加密）', autocomplete: 'off' }) : null;
    const pw = h('input', { type: 'password', placeholder: '钱包密码（至少 8 位，用来加密私钥）', autocomplete: 'new-password' }); const rem = h('input', { type: 'checkbox' });
    const over = h('input', { type: 'checkbox' });
    box.append(t === 'new' ? h('p', {}, '程序会在你电脑上生成一个全新钱包，用你设的密码加密保存。生成后会显示一次助记词，请抄在纸上收好。') : h('p', {}, '把小号钱包的私钥粘到这里（只在这台电脑本地加密保存，不会上传）。'),
      pk, h('div', { style: 'height:8px' }), pw,
      h('label', { class: 'chk' }, rem, '记住钱包密码（保存在本机 .env，重启后自动解锁；不勾选则每次重启后要在看板输入一次）'),
      S.wallet.hasLocal ? h('label', { class: 'chk' }, over, '覆盖已有本地钱包（先确认旧钱包里没有钱）') : null,
      h('button', { onclick: async () => { try { const r = await api('/api/wallet/create', { password: pw.value, privateKey: pk ? pk.value : null, remember: rem.checked, overwrite: over.checked }); if (pk) pk.value = ''; pw.value = ''; S = await api('/api/settings');
        box.replaceChildren(h('p', { class: 'ok' }, '钱包已就绪，地址：'), h('div', { class: 'mono' }, r.address), h('p', {}, '往这个地址转少量 BNB（BSC 链）就能用于真实交易。'),
          r.mnemonic ? h('div', { class: 'danger-note' }, h('b', {}, '助记词（只显示这一次，请抄在纸上，不要截图、不要发给任何人）：'), h('div', { class: 'mono', style: 'margin-top:6px;font-size:16px' }, r.mnemonic)) : null); } catch (e) { msg(m, e.message, 'bad'); } } }, t === 'new' ? '生成钱包' : '导入'));
  }
  nav(c, 3, async () => { S = await api('/api/settings'); wizard(4); });
}
const RISK_FIELDS = [
  ['tier85_bnb', '分数 ≥85 每笔买入', 'BNB'], ['tier70_bnb', '分数 ≥70 每笔买入', 'BNB'], ['tier55_bnb', '分数 ≥55 每笔买入', 'BNB'], ['tier50_bnb', '分数 ≥50 每笔买入', 'BNB'],
  ['base_cap_bnb', '每天最多花（普通档）', 'BNB'], ['hard_cap_bnb', '每天绝对上限（仅 85+ 分）', 'BNB'], ['add_fast_grad_bnb', '快速毕业加仓', 'BNB'], ['slip', '滑点', '%'], ['reserve', '钱包至少留作 gas', 'BNB'], ['stop_hours', '没毕业时最多拿几小时', '小时'],
];
const STRATS = [['xianshouV2', '先手 V2', '三路雷达找新币和慢热币，五维打分：60 分以上提醒，X 复评通过且最终 ≥70 分才买（默认模拟盘）'], ['xianshou', '消息先手', '大佬在 X 一发帖，几秒内找到对应新币并买入'], ['fastgrad', '热门币捕捉', '新币冲满内盘时，由 AI 判断是不是真龙头'], ['organicLeader', '自然龙头通道', '没有大佬发帖，但真实买家多、筹码分散、是同名龙头，也允许买'], ['kolBonus', '聪明钱参考', '你自己的 KOL/聪明钱钱包清单买入时加分（清单要自己填）'], ['ewxAdd', '自动加仓', '买入后表现好时小额加仓']];
const GANG_STRATS = [['gangWatch', 'GANG 内盘进度', 'GANG / four.meme / Flap 内盘进度到 50%、80% 时各小额买一次，毕业后分档止盈、到时止损'], ['gangFair', 'GANG 打新', 'GANG 公平发射：开盘前按人数和进度打新，开盘后跌深反弹小额买；亏损到上限自动停'], ['gangNewmode', 'GANG 持续打新', 'fly 发射台新币创建时提醒（默认只提醒，配置里 autoBuy 打开才会打新）'], ['gangNewpad', 'GANG 新模式提醒', 'gang.fun 出现新的发射模式或新合约时提醒（只提醒，不买）']];
const GANG_FIELDS = [['max_usdt_per_buy', 'GANG 单笔上限', 'U'], ['max_bnb_per_buy', '持续打新单笔上限', 'BNB'], ['max_loss_usd', 'GANG 打新亏损熔断', 'U']];
function strategyForm(c, s) {
  const ins = {}; const tg = {}; const gi = {};
  c.append(h('h3', {}, '要开启的功能'), ...STRATS.map(([k, n, d]) => { tg[k] = h('input', { type: 'checkbox', checked: s.strategies[k] !== false }); return h('label', { class: 'chk' }, tg[k], h('span', {}, h('b', {}, n), ' — ', d)); }));
  c.append(h('h3', {}, '金额与风控（默认故意设得很小）'), h('div', { class: 'grid' }, RISK_FIELDS.map(([k, n, u]) => { ins[k] = h('input', { type: 'number', step: 'any', min: '0', value: s.risk[k] }); return h('div', {}, h('label', {}, `${n}（${u}）`), ins[k]); })));
  c.append(h('h3', {}, 'GANG 监控（可选，默认关闭）'), h('p', { class: 'muted' }, '独立于上面的策略。默认是模拟/只提醒：只有“真实交易”和“GANG 自动交易”都打开时才会真的下单。'),
    ...GANG_STRATS.map(([k, n, d]) => { tg[k] = h('input', { type: 'checkbox', checked: s.strategies[k] === true }); return h('label', { class: 'chk' }, tg[k], h('span', {}, h('b', {}, n), ' — ', d)); }),
    h('div', { class: 'grid' }, GANG_FIELDS.map(([k, n, u]) => { gi[k] = h('input', { type: 'number', step: 'any', min: '0', value: s.gang?.[k] ?? '' }); return h('div', {}, h('label', {}, `${n}（${u}）`), gi[k]); })));
  return () => ({ strategies: Object.fromEntries(Object.entries(tg).map(([k, e]) => [k, e.checked])), risk: Object.fromEntries(Object.entries(ins).map(([k, e]) => [k, Number(e.value)])), gang: Object.fromEntries(Object.entries(gi).map(([k, e]) => [k, Number(e.value)])) });
}
function wStrategy(c) {
  const m = h('div', { class: 'msg' }); c.append(h('h2', {}, '第 5 步：选择策略和额度'));
  const read = strategyForm(c, S); c.append(m);
  nav(c, 4, async () => { try { S = await api('/api/settings', { ...read(), setupDone: true, mode: 'paper' }); badge(); wizard(5); } catch (e) { msg(m, e.message, 'bad'); } });
}
function wDone(c) {
  c.append(h('h2', {}, '🎉 设置完成，已用模拟盘启动'),
    h('p', {}, '程序已经在后台运行：扫描新币、接收 X 帖子、AI 复评。模拟盘只记录“它会怎么买卖”，不会花钱。'),
    h('p', {}, '建议先观察几天模拟盘结果，觉得靠谱、也理解了风险，再到“设置 → 真实交易”打开真钱模式。'),
    h('button', { onclick: () => { $('#nav').hidden = false; tab('home'); } }, '进入看板'));
}

// ---------------- main tabs ----------------
function tab(name) {
  clearInterval(timer);
  document.querySelectorAll('#nav .tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  ({ home, settingsTab, accounts, logs })[name === 'settings' ? 'settingsTab' : name]();
}
document.addEventListener('click', (e) => { const t = e.target.closest('#nav .tab'); if (t) tab(t.dataset.tab); });
$('#logoutBtn').addEventListener('click', async () => { await api('/api/logout', {}).catch(() => {}); boot(); });

async function home() {
  const root = h('div'); app().replaceChildren(root);
  const draw = async () => {
    let st; try { st = await api('/api/status'); } catch (e) { root.replaceChildren(h('p', { class: 'bad' }, e.message)); return; }
    let bal = null; try { bal = await api('/api/wallet/balance'); } catch {}
    const procRows = Object.entries(st.procs).filter(([n]) => !st.gang || !(n in st.gang.enabled) || st.gang.enabled[n]).map(([n, p]) => h('div', { class: 'stat' }, h('div', { class: 'k' }, p.label), h('div', { class: 'v ' + (p.running ? 'ok' : 'bad') }, p.running ? '运行中' : '已停止'), h('div', { class: 'k' }, p.restarts ? `重启 ${p.restarts} 次` : ' ')));
    const kws = st.live?.libKws ?? '-';
    root.replaceChildren(
      st.killed ? h('div', { class: 'danger-note' }, '⛔ 紧急停止已开启：不会再买入任何新币（已有持仓的止盈止损照常）。') : null,
      st.mode === 'real' && st.paperRun ? h('div', { class: 'danger-note' }, '你选择了真实交易，但钱包还没就绪（未解锁或未配置），目前仍按模拟盘运行。请到“设置 → 钱包”解锁。') : null,
      h('div', { class: 'card' }, h('h2', {}, '运行状态'), h('div', { class: 'grid' }, procRows,
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '今天已花'), h('div', { class: 'v' }, (st.live?.spent ?? 0).toFixed?.(4) + ' BNB'), h('div', { class: 'k' }, `上限 ${S.risk.base_cap_bnb} BNB`)),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '钱包余额'), h('div', { class: 'v' }, bal?.bnb == null ? '-' : bal.bnb.toFixed(4) + ' BNB'), h('div', { class: 'k mono' }, bal?.address ? short(bal.address) : '未连接')),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, '扫描延迟'), h('div', { class: 'v' }, st.detect ? `${st.detect.lag ?? '-'} 块` : '-'), h('div', { class: 'k' }, st.detect ? fmtT(st.detect.at) : '')),
        h('div', { class: 'stat' }, h('div', { class: 'k' }, 'X 帖子'), h('div', { class: 'v' }, st.xpoll?.keySet ? `${st.xpoll.ingested || 0} 条` : '未设置密钥'), h('div', { class: 'k' }, st.xpoll?.lastErr ? '错误：' + st.xpoll.lastErr : `词库 ${kws} 个`))),
        h('div', { class: 'row', style: 'margin-top:12px' },
          st.killed ? h('button', { onclick: async () => { await api('/api/control', { action: 'kill-off' }); draw(); } }, '解除紧急停止') : h('button', { class: 'danger', onclick: async () => { if (confirm('确定紧急停止？停止后不会再买入新币。')) { await api('/api/control', { action: 'kill-on' }); draw(); } } }, '⛔ 紧急停止买入'),
          h('button', { class: 'ghost', onclick: async () => { await api('/api/control', { action: 'restart', name: 'all' }); setTimeout(draw, 1500); } }, '重启全部程序'))),
      h('div', { class: 'card' }, h('h2', {}, '当前持仓'), table(['币', '平台', '成本 BNB', '现值 BNB', '回撤', '已毕业'], (st.live?.open || []).map((p) => [p.sym, p.platform, p.cost, p.val ?? '-', p.dd == null ? '-' : Math.round(p.dd * 100) + '%', p.graduated ? '是' : '否']), '还没有持仓')),
      h('div', { class: 'card' }, h('h2', {}, '最近买卖记录'), table(['时间', '动作', '币', 'BNB', '原因'], st.trades.map((t) => [t.ts, (t.dry ? '[模拟] ' : '') + (t.type || ''), t.symbol || short(t.token), t.bnb ?? '', String(t.why || '').slice(0, 80)]), '还没有买卖')),
      h('div', { class: 'card' }, h('h2', {}, '热门币 AI 复评'), table(['时间', '决定', '分数', '币', '理由'], st.fastgrad.map((d) => [fmtT(d.time), d.action === 'buy' ? '买' : '跳过', d.score, short(d.address), String(d.reason || '').slice(0, 120)]), '还没有复评')),
      h('div', { class: 'card' }, h('h2', {}, '最近的决定'), table(['时间', '动作', '币', '原因'], st.decisions.slice(0, 25).map((d) => [d.ts, d.act, d.sym || short(d.token), String(d.why || '').slice(0, 120)]), '还没有记录')),
      st.gang && Object.values(st.gang.enabled).some(Boolean) ? h('div', { class: 'card' }, h('h2', {}, 'GANG 监控' + (st.gang.sim ? '（模拟 / 只提醒）' : '（真实自动交易）')), table(['时间', '来源', '事件', '币', '说明'], st.gang.rows.map((r) => [r.ts, r.src, r.type || '', r.symbol || short(r.token), String(r.msg || (r.level != null ? '进度 ' + r.level + '%' : '')).slice(0, 120)]), '还没有事件（GANG 新币出现、进度到档位时会显示在这里）')) : null,
      h('div', { class: 'card' }, h('h2', {}, '刚发现的新币'), table(['时间', '平台', '币', '合约'], st.tokens.map((t) => [fmtT(t.time), t.platform, `${t.symbol || ''} ${t.name ? '(' + t.name + ')' : ''}`, short(t.token)]), '扫描刚启动，稍等…')));
  };
  await draw(); timer = setInterval(draw, 8000);
}
function table(head, rows, empty) { if (!rows.length) return h('p', { class: 'muted' }, empty); return h('table', {}, h('thead', {}, h('tr', {}, head.map((x) => h('th', {}, x)))), h('tbody', {}, rows.map((r) => h('tr', {}, r.map((x) => h('td', {}, x == null ? '' : String(x))))))); }

async function settingsTab() {
  S = await api('/api/settings'); badge();
  const root = h('div'); app().replaceChildren(root);
  // real trading
  const real = h('div', { class: 'card' }, h('h2', {}, '真实交易开关'));
  if (S.mode === 'real') real.append(h('p', { class: 'bad' }, '当前：真实交易已开启（会用你钱包里的 BNB 买卖）。'), h('button', { onclick: async () => { S = await api('/api/settings', { mode: 'paper' }); settingsTab(); } }, '切回模拟盘'));
  else { const conf = h('input', { placeholder: '输入：我已了解风险' }); const m = h('div', { class: 'msg' });
    real.append(h('p', {}, '当前：模拟盘（不花钱）。'), h('div', { class: 'danger-note' }, '打开前请确认：①已连接小号钱包并转入少量 BNB；②已看过几天模拟盘结果；③理解可能亏光。打开后程序会自动用真钱买卖，不再问你。'), conf,
      h('button', { class: 'danger', style: 'margin-top:8px', onclick: async () => { try { S = await api('/api/settings', { mode: 'real', confirm: conf.value.trim() }); settingsTab(); } catch (e) { msg(m, e.message, 'bad'); } } }, '开启真实交易'), m); }
  // wallet
  const w = h('div', { class: 'card' }, h('h2', {}, '钱包'), h('p', {}, '类型：', S.wallet.type === 'local' ? '本地加密钱包' : S.wallet.type === 'binance' ? '币安 Agentic Wallet' : '未连接'), S.wallet.address ? h('p', { class: 'mono' }, S.wallet.address) : null);
  if (S.wallet.type === 'local') { const pw = h('input', { type: 'password', placeholder: '钱包密码' }); const rem = h('input', { type: 'checkbox' }); const m = h('div', { class: 'msg' });
    w.append(h('p', {}, S.wallet.unlocked ? h('span', { class: 'ok' }, '已解锁') : h('span', { class: 'warn' }, '未解锁（真实交易需要解锁）')), pw, h('label', { class: 'chk' }, rem, '记住密码（保存在本机 .env）'),
      h('div', { class: 'row' }, h('button', { onclick: async () => { try { await api('/api/wallet/unlock', { password: pw.value, remember: rem.checked }); pw.value = ''; settingsTab(); } catch (e) { msg(m, e.message, 'bad'); } } }, '解锁'), h('button', { class: 'ghost', onclick: async () => { await api('/api/wallet/lock', {}); settingsTab(); } }, '锁定并忘记密码')), m); }
  w.append(h('div', { style: 'margin-top:10px' }, h('button', { class: 'ghost', onclick: () => { const c = h('div', { class: 'card' }, stepBar(3)); app().replaceChildren(c); wWallet(c); } }, '更换 / 连接钱包')));
  // keys
  const keys = h('div', { class: 'card' }, h('h2', {}, '接口密钥'), h('p', { class: 'muted' }, '只保存在本机 .env，页面不会显示已保存的密钥。'));
  const kt = keyRow('TWITTRAPI_API_KEY', 'TwittrAPI 密钥', S.keys.twittrapi), ko = keyRow('OPENAI_API_KEY', 'OpenAI 密钥', S.keys.openai), kr = keyRow('BSC_RPC_PRIVATE', '自己的 BSC RPC（可选，默认用免费公共节点）', S.keys.privateRpc); const km = h('div', { class: 'msg' });
  keys.append(h('label', {}, `TwittrAPI ${S.keys.twittrapi ? '✅' : '❌'}`), kt, h('label', {}, `OpenAI ${S.keys.openai ? '✅' : '（可选）'}`), ko, h('label', {}, `自己的 RPC ${S.keys.privateRpc ? '✅' : '（可选）'}`), kr,
    h('div', { class: 'row', style: 'margin-top:10px' }, h('button', { onclick: async () => { const up = {}; for (const i of [kt, ko, kr]) if (i.value) up[i.dataset.key] = i.value; try { await api('/api/keys', up); msg(km, '已保存，相关程序已重启', 'ok'); settingsTab(); } catch (e) { msg(km, e.message, 'bad'); } } }, '保存'),
      h('button', { class: 'ghost', onclick: async () => { const r = await api('/api/test/twittrapi', {}); msg(km, 'TwittrAPI：' + r.msg, r.ok ? 'ok' : 'bad'); } }, '测试 TwittrAPI'), h('button', { class: 'ghost', onclick: async () => { const r = await api('/api/test/openai', {}); msg(km, 'OpenAI：' + r.msg, r.ok ? 'ok' : 'bad'); } }, '测试 OpenAI')), km);
  // strategies
  const sc = h('div', { class: 'card' }, h('h2', {}, '策略与额度')); const read = strategyForm(sc, S); const sm = h('div', { class: 'msg' });
  sc.append(h('button', { style: 'margin-top:10px', onclick: async () => { try { S = await api('/api/settings', read()); msg(sm, '已保存（几秒内生效）', 'ok'); } catch (e) { msg(sm, e.message, 'bad'); } } }, '保存'), sm);
  const gc = h('div', { class: 'card' }, h('h2', {}, 'GANG 自动交易'));
  if (S.gang?.autoTrade) gc.append(h('p', { class: S.mode === 'real' ? 'bad' : 'warn' }, S.mode === 'real' ? '已开启：打开的 GANG 监控会用真钱下单（每笔不超过上面的上限）。' : '已开启，但当前是模拟盘，所以仍然只模拟。'), h('button', { onclick: async () => { S = await api('/api/settings', { gang: { autoTrade: false } }); settingsTab(); } }, '关闭（改回只提醒/模拟）'));
  else { const gconf = h('input', { placeholder: '输入：我已了解风险' }); const gm = h('div', { class: 'msg' });
    gc.append(h('p', {}, '当前：GANG 监控只模拟 / 只提醒。'), h('p', { class: 'muted' }, '打开后，并且“真实交易”也开启时，勾选的 GANG 监控会自动用真钱小额下单。'), gconf,
      h('button', { class: 'danger', style: 'margin-top:8px', onclick: async () => { try { S = await api('/api/settings', { gang: { autoTrade: true }, confirm: gconf.value.trim() }); settingsTab(); } catch (e) { msg(gm, e.message, 'bad'); } } }, '允许 GANG 自动交易'), gm); }
  root.append(real, w, keys, sc, gc);
}
async function accounts() {
  const root = h('div', { class: 'card' }, h('h2', {}, 'X 监控账号'), h('p', { class: 'muted' }, '“评分买币”的账号发帖后，帖子里的词会用来匹配新币；“只观察”只记录不买。每个账号都要同步到 TwittrAPI 才会收到帖子（免费版只能 1 个）。')); app().replaceChildren(root);
  const m = h('div', { class: 'msg' }); let d;
  try { d = await api('/api/accounts'); } catch (e) { root.append(h('p', { class: 'bad' }, e.message)); return; }
  if (d.remoteError) root.append(h('p', { class: 'warn' }, d.remoteError));
  root.append(table(['账号', '说明', '模式', 'TwittrAPI 状态', ''], [], ''));
  const tb = h('tbody'); root.lastChild.replaceWith(h('table', {}, h('thead', {}, h('tr', {}, ['账号', '说明', '模式', 'TwittrAPI 状态', '操作'].map((x) => h('th', {}, x)))), tb));
  for (const a of d.accounts) tb.append(h('tr', {}, h('td', {}, '@' + a.handle), h('td', {}, a.role || a.displayName || ''), h('td', {}, a.mode === 'score' ? '评分买币' : '只观察'), h('td', {}, a.remote ? a.remote.text : '未连接 TwittrAPI'),
    h('td', {}, h('button', { class: 'ghost', onclick: async () => { try { await api('/api/accounts/sync', { handle: a.handle }); accounts(); } catch (e) { msg(m, e.message, 'bad'); } } }, '同步到 TwittrAPI'), ' ',
      a.core ? null : h('button', { class: 'ghost', onclick: async () => { if (!confirm('删除 @' + a.handle + '？')) return; try { await api('/api/accounts/remove', { handle: a.handle }); accounts(); } catch (e) { msg(m, e.message, 'bad'); } } }, '删除'))));
  const hi = h('input', { placeholder: '要添加的 X 用户名，例如 elonmusk' }); const md = h('select', {}, h('option', { value: 'alert' }, '只观察'), h('option', { value: 'score' }, '评分买币'));
  root.append(h('h3', {}, '添加账号'), h('div', { class: 'row' }, hi, md, h('button', { onclick: async () => { try { await api('/api/accounts/add', { handle: hi.value, mode: md.value }); accounts(); } catch (e) { msg(m, e.message, 'bad'); } } }, '添加')), m);
}
async function logs() {
  const sel = h('select', {}, ['detect', 'live', 'fastgrad', 'xpoll', 'kol', 'gangwatch', 'gangfair', 'gangnew', 'gangnewpad'].map((n) => h('option', { value: n }, n))); const pre = h('pre'); const root = h('div', { class: 'card' }, h('h2', {}, '程序日志（最近 80 行）'), sel, pre); app().replaceChildren(root);
  const draw = async () => { try { pre.textContent = (await api('/api/logs?name=' + sel.value)).text || '（还没有日志）'; } catch (e) { pre.textContent = e.message; } };
  sel.addEventListener('change', draw); await draw(); timer = setInterval(draw, 5000);
}
boot().catch((e) => app().replaceChildren(h('p', { class: 'bad' }, '连接看板失败：' + e.message)));
