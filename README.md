# Meme 自动交易系统（BNB Chain）

> ⚠️ **风险提示（请先读）**：本项目仅供学习和研究，**不构成任何投资建议**。Meme 币波动极大，绝大多数最终归零，自动交易程序也会出错、会被骗、会遇到网络故障。**你可能亏掉投入的全部资金。** 只用新建的“小号”钱包、只放亏得起的少量 BNB。作者和贡献者不对任何损失负责。

这套系统 7×24 小时盯着 BNB Chain 上的 Meme 市场，覆盖 Flap、four.meme、GANG 等主流发射平台和 PancakeSwap。

- **消息先手**：行业大佬在 X 上一发帖，系统几秒内就能找到对应的新币，自动买入。
- **先手 V2**：三路雷达找新币和慢热币，五维打分，60 分以上提醒；X 复评通过且最终 ≥70 分才小额买入，自动止盈止损。
- **热门币捕捉**：新币上线就开始跟踪，由 AI 从中挑出真正的热门龙头，避开仿盘和假盘。
- **聪明钱参考**：跟踪 KOL 和聪明钱钱包在买什么，作为加分依据。
- **自动风控与止盈**：按评分决定买多少，每天有额度上限，持仓会自动止盈、自动防砸盘。

**默认是模拟盘**：只记录“它会怎么买卖”，一分钱都不花。真实交易必须你自己在看板里明确打开。

---

## 目录
1. [它能做什么](#它能做什么)
2. [你需要准备什么](#你需要准备什么)
3. [安装和启动（3 步）](#安装和启动3-步)
4. [新手引导：在看板里一步步设置](#新手引导在看板里一步步设置)
5. [如何获取各个密钥](#如何获取各个密钥)
6. [连接钱包](#连接钱包)
7. [从模拟盘切换到真实交易](#从模拟盘切换到真实交易)
8. [让它一直运行](#让它一直运行)
9. [常见问题](#常见问题)
10. [先手 V2](#先手-v2当前主策略默认开启默认模拟盘)
11. [English (short)](#english-short)

---

## 它能做什么

| 模块 | 做什么 | 依赖 |
|---|---|---|
| 新币扫描 | 实时扫描 Flap、four.meme（含 OpenFour）、GANG、PancakeSwap 等平台的新币 | 免费公共 BSC 节点（自动切换、限速保护） |
| 消息先手 | 接收 CZ、何一、马斯克、币安等账号的新帖，帖子里的词/梗和新币名字匹配，打分后买入 | TwittrAPI（账号监控） |
| 热门币捕捉 | 几分钟内冲满内盘的币进入复评：AI 判断是不是真龙头；“自然龙头通道”由程序核验真实买家 ≥150、最大买家 ≤10%、同名币里市值最高等条件 | OpenAI（可选） |
| 聪明钱参考 | KOL / 聪明钱钱包在新币早期买入时加分，卖出时扣分（自带一份示例清单，可自己改） | 无 |
| 先手 V2 | 三路雷达找币，硬过滤 + 五维打分 + 共振加分，60 分以上提醒，X 复评通过且 ≥70 分才买；自动止盈止损；每日复盘 | 无（GMGN 可选） |
| GANG 监控（可选） | GANG 内盘进度买入与分档止盈、公平发射打新、持续打新提醒、新发射模式提醒；默认关闭，打开后也默认只模拟/只提醒 | 无 |
| 风控与止盈 | 按分数分档买入、每日额度上限、高税/刷量/机器人/筹码集中度检查、翻倍后收回本金、早期钱包撤出或内盘回落时卖出、毕业后止损、时间止损 | 无 |
| 看板 | 新手引导、运行状态、持仓、买卖记录、AI 复评结果、紧急停止、日志 | 无 |

## 你需要准备什么

- 一台能一直开着的电脑或云服务器（macOS / Linux；Windows 请用 [WSL](https://learn.microsoft.com/zh-cn/windows/wsl/install)）。
- [Node.js](https://nodejs.org) 20 或更新版本（装好后在终端输入 `node -v` 能看到版本号）。
- 一个 TwittrAPI 账号（消息先手需要；免费版可监控 1 个账号）。
- （可选）一个 OpenAI 账号，用于热门币 AI 复评。
- （真实交易时）一个新建的小号钱包，里面放少量 BNB（BSC 链）。

## 安装和启动（3 步）

```bash
# 1. 下载代码
git clone <这个仓库的地址> meme-autotrader
cd meme-autotrader

# 2. 一键安装并启动
./start.sh
#   （等价于：npm install && npm run setup && npm start）

# 3. 用浏览器打开
#   http://localhost:8787
```

想用 Docker：`docker compose up -d`，然后打开 http://localhost:8787 。

> 看板默认只允许**这台电脑自己**访问（127.0.0.1）。如果装在云服务器上，请用 SSH 端口转发访问：`ssh -L 8787:localhost:8787 你的服务器`，然后在自己电脑上打开 http://localhost:8787 。不要把看板直接暴露到公网。

## 新手引导：在看板里一步步设置

第一次打开看板会自动进入引导，共 6 步：

1. **风险提示与看板密码**：读完风险提示并勾选，然后设一个看板密码（至少 8 位，只保存在本机，加密存储）。
2. **X 帖子监控**：粘贴 TwittrAPI 密钥，点“保存并测试”。不想现在弄可以跳过，消息先手会暂停，其他功能照常。
3. **AI 复评（可选）**：粘贴 OpenAI 密钥。不填也能用，热门币只记录不买（或勾选“只靠程序核验的自然龙头通道”）。
4. **连接钱包**：可以先不连（只模拟），也可以新建/导入本地小号钱包，或使用币安 Agentic Wallet。详见[连接钱包](#连接钱包)。
5. **策略与额度**：选要开启的功能，设置每笔金额和每天上限（默认很小：每笔 0.002–0.01 BNB，每天最多 0.03 BNB）。
6. **完成**：程序自动以**模拟盘**启动。

所有设置以后都能在看板的“设置”页修改。也可以在终端运行 `npm run doctor` 做体检。

## 如何获取各个密钥

### TwittrAPI（X 帖子监控）
1. 打开 [app.twittrapi.com](https://app.twittrapi.com) 注册登录。
2. 复制你的 API Key，填到看板“设置 → 接口密钥”。
3. 在 TwittrAPI 后台的 **Monitors（账号监控）** 开通套餐：免费版可监控 1 个账号（约 60 秒送达）；监控多个账号或要 5 秒/1 秒送达需付费（按月）。
4. 回到看板“X 监控账号”页，点账号旁边的“同步到 TwittrAPI”。免费版建议只同步 `cz_binance`。

本程序用 TwittrAPI 的 Pull API 每隔几秒拉一次新帖，**不需要公网地址或服务器回调**。

### OpenAI（可选）
1. 打开 [platform.openai.com/api-keys](https://platform.openai.com/api-keys) 创建密钥。
2. 在 Billing 里充少量余额（每复评一个币大约几美分，取决于模型）。
3. 填到看板“设置 → 接口密钥”。默认模型 `gpt-5.5`，可在引导第 3 步改成更便宜的模型。
4. 想用其他兼容 OpenAI 接口的服务，在 `.env` 里设置 `OPENAI_BASE_URL`。

### BSC 节点
默认只用免费公共节点，无需任何密钥。想更稳定可以在 `.env` 里填 `BSC_RPC_PRIVATE`（你自己的 RPC 地址）。

## 连接钱包

| 方式 | 适合谁 | 说明 |
|---|---|---|
| A. 先不连 | 所有新手 | 只跑模拟盘 |
| B. 新建本地小号钱包（推荐） | 想用真钱的新手 | 程序在你电脑上生成新钱包，用你设的密码加密保存到 `data/wallet.enc.json`。助记词只显示一次，请抄在纸上 |
| C. 导入已有小号私钥 | 已有专用小号 | 私钥只在本机加密保存 |
| D. 币安 Agentic Wallet | 会用命令行的用户 | `npm i -g @binance/agentic-wallet`，用 `baw` 登录你自己的钱包；私钥由币安托管，程序只调用 `baw` 发交易 |

安全要点：
- 私钥、助记词、钱包密码**永远不要**发给任何人，包括 AI 聊天助手。
- 只往小号转你亏得起的钱。用完可以随时把钱转回主钱包。
- 钱包密码可选择“记住”（存在本机 `.env`，重启后自动解锁）；不记住则每次重启后要在看板输入一次，更安全。
- 本地钱包发交易前会先模拟（会失败的交易不会发出），并且同一时间只发一笔，自动处理 nonce。

## 聪明钱 / KOL 清单

项目自带一份示例清单（第一次运行时复制到 `data/meme/`）：

- `data/meme/smart_wallets.json`：7 个“聪明钱”钱包，是用公开链上数据回测筛出来的（新币发射约 3 分钟内买入、之后翻倍或毕业的比例明显高于平均）。
- `data/meme/kol_wallets.json`：2 个 KOL 钱包，归属来自第三方 KOL 追踪网站的公开标注，不是本人声明，可能不准。

这些清单会过时，建议你自己维护：直接编辑上面两个文件，几秒内自动生效。格式：

```json
{ "smart": [ { "address": "0x……", "note": "可选备注" } ] }
{ "kols":  [ { "address": "0x……", "name": "某 KOL", "source": "公开来源链接" } ] }
```

聪明钱权重 1.0，KOL 权重 0.3；它们在新币发射后约 3 分钟内买入会加分（最多 +15），卖出过半会扣分。它只影响加仓和复评，不会单独触发买入。

## 先手 V2（当前主策略，默认开启、默认模拟盘）

先手 V2 是一套“小仓位、抓极早期”的 Meme 筛选策略：宁可多亏几次小的，也要在市值还很低的时候找到少数能涨很多倍的币。

**三条找币路线**
- 发射台速通：新币上线后第 3、10、30 分钟各检查一次（Flap、four.meme、OpenFour）。
- 慢热二波：扫描上线 1 小时到 7 天、还活着的池子。
- GMGN 热门榜（可选，需要你自己的 GMGN API）：定期读取 BSC 热门榜。**热门榜上发行超过 24 小时（或发行时间查不到）的币只提醒，不自动买。**

**先过滤，再打分**
- 硬过滤：流动性、成交量、成交笔数太低，流动性与市值比例异常，貔貅盘/不能卖/黑名单，买卖税过高（>10%），前 10 持仓过于集中等，直接淘汰。
- 五维打分（满分 100）：真实资金动量、筹码与合约健康度、叙事、社媒、聪明钱。GMGN 数据可用时会补充健康度（持币人数、锁池、头像是否被反复使用、老鼠仓、捆绑买入等）。
- **共振加分**：BSC 上 15 分钟内有 15 个不同的聪明钱/KOL 钱包买入同一个币，+3 分。共振只加分，不会单独触发买入；原本不到 70 分的币不会因为共振达到 70 分，不到 85 分的不会被抬到 85 分；共振在最后一次达到条件后 60 分钟内有效。
- **同名龙头拦截**：如果已经有一个同名币市值超过 100 万美元，这个同名仿盘直接淘汰，不提醒也不买。

**早期共振提醒（10 万美元市值以内的新盘，只提醒）**：复用共振模块已经收集到的 BSC 聪明钱/KOL 买入记录，不额外调用 GMGN 热门榜。满足下面条件就写入 `data/meme/v2_early_resonance_alerts.jsonl`：
- 15 分钟内有至少 4 个不同的聪明钱/KOL 钱包买入同一个币；
- 市值在 1 万到 10 万美元之间；币龄不超过 24 小时（发行时间查不到的不报）；
- 流动性至少 5 千美元；还在发射台内盘、流动性未知的也放行；
- 不是貔貅盘、买卖税不超过 10%、头像没有被反复使用（复用 ≥5 次视为仿盘）、没有市值超过 100 万美元的同名龙头。
- 同一个合约只报一次；同名但不同合约的币，6 小时内只报第一个。
- **只提醒，绝不自动买**，和原来“15 个钱包共振加分”完全独立，也不改变五维打分、自动买入和止盈止损。参数在 `v2_config.json` 的 `earlyResonance` 里。

**提醒怎么写（早期共振提醒和高潜观察都适用）**
- 每条提醒都要说明这个币的**叙事**：它为什么发行、背后的故事、梗或原帖是什么。查不到明确来源就写“暂未找到明确来源”，不要猜。
- 默认**不列常规安全项**（是否貔貅、税率、持币人数、前 10 持仓等）。只有老鼠仓或捆绑占比**明显偏高**（大约超过 25%–30%）时，顺嘴提一句；不要因此不发提醒。

**分数怎么用**
| 分数 | 处理 |
|---|---|
| < 60 | 跳过 |
| 60–69 | 提醒，进入 X 复评队列（高潜观察），不买 |
| 70–84 | X 复评通过后买入：默认 0.01 BNB |
| ≥ 85 | X 复评通过后买入：默认 0.02 BNB |

**X 复评（买入前必须做）**：监控程序只负责打分和提醒，**不会自己下单**。每个 60 分以上的币会进入 `data/meme/v2_review_queue.jsonl`。你（或你的 AI 助手）要去看这个币在 X 上的讨论是不是真人社区（而不是投票机器人刷出来的）、它是不是同名币里的龙头，然后记录复评结果：

```bash
node src/meme/v2_review.mjs list                              # 看待复评的币
node src/meme/v2_review.mjs pass 0x合约地址 76 "X 上真实讨论多，是同名龙头"   # 复评通过，并给出最终分数
node src/meme/v2_review.mjs fail 0x合约地址 "X 上几乎全是机器人"          # 复评不通过
node src/meme/v2_review.mjs buy  0x合约地址                    # 复评通过且最终 ≥70 分才会买
```

买入程序会再次检查：复评是否通过、分数是否 ≥70、热门榜币是否超过 24 小时、是否买过、当天买入次数上限（默认 4 次）、钱包余额是否够（买入金额 + gas 保留）、紧急停止开关。模拟盘下只记录一笔模拟买入，不签名、不发送交易。

**止盈止损**：看板会自动运行“先手 V2 止盈止损”程序，每 18 秒检查一次持仓（连续 2 次满足才执行）：
- 涨到买入成本的 2 倍：卖出一部分，收回一半本金，剩下的继续拿着博更大涨幅。
- 跌到买入成本的 0.3 倍：全部卖出止损。

**每日复盘**：
```bash
node src/meme/v2_daily_review.mjs --days 1     # 最近 1 天
node src/meme/v2_daily_review.mjs --days 7     # 最近 7 天
```
会统计提醒过的币现在怎么样（多少已经归零、多少涨过 100 万）、拦截原因、复评结果，以及持仓按各自买入成本计算的盈亏（模拟盘和实盘分开算）。

**GMGN（可选）**：安装 `npm i -g gmgn-cli`，按 gmgn-cli 的说明配置你自己的 GMGN API Key。没有 GMGN 时，V2 仍会用 DexScreener / GeckoTerminal 的数据打分，只是少了 GMGN 健康度和共振加分。

**调整参数**：编辑 `data/meme/v2_config.json`（分数线、过滤条件、金额、每天次数、止盈止损倍数）。改完后在看板重启“先手 V2 监控”。真实交易还需要把里面的 `V2_AUTO_BUY` 改成 `true`，并且看板处于真实交易模式。

## GANG 监控（可选，默认关闭）

在“新手引导第 5 步”或“设置 → 策略与额度”里勾选。每个都是独立程序，由看板自动启动和重启：

| 开关 | 做什么 |
|---|---|
| GANG 内盘进度 | GANG / four.meme / Flap 内盘进度到 50%、80% 时各小额买一次；买不进内盘时可改走 PancakeSwap；毕业后按倍数分档止盈，毕业 30 分钟 / 24 小时还没止盈就分批卖出，内盘冲到 80% 又跌回 40% 止损，12 小时时间止损 |
| GANG 打新 | GANG 公平发射：A 计划开盘前按“已售比例 + 参与人数”打新，30 分钟没开盘就退回；B 计划开盘后价格跌到打新价 0.35 倍以下、参与人数够多时小额买入，翻倍卖一半、跌 40% 或 24 小时卖光；总亏损超过上限自动停止开新仓 |
| GANG 持续打新 | fly 发射台有新币创建、满额、开盘时提醒；配置里 `autoBuy` 打开才会小额打新 |
| GANG 新模式提醒 | gang.fun 出现新的发射模式或新发射台合约时提醒（只提醒，不买） |

**安全默认：** 只有“真实交易”和“设置 → GANG 自动交易”**都**打开时，GANG 监控才会真的下单；否则它们以模拟方式运行（强制使用模拟钱包，不可能签名或发送交易），事件和“会怎么买”显示在看板首页的“GANG 监控”卡片。每笔金额会被“GANG 单笔上限”（默认 2U）和“持续打新单笔上限”（默认 0.003 BNB）压住，打新亏损熔断默认 10U。

想细调规则（档位、止盈倍数、止损时间等），编辑 `data/gang/` 下对应的 json（第一次运行时从 `src/gang_seed/` 复制，每个文件里有 `_说明`），10 秒内自动生效。不想碰的币写进 `data/gang/skip_tokens.json`：`{"tokens":["0x……"]}`。

## 从模拟盘切换到真实交易

建议先跑几天模拟盘，在看板上看它会买哪些币、结果如何。确定要用真钱时：

1. 在“设置 → 钱包”连接小号钱包，往钱包地址转少量 BNB（BSC 链），本地钱包需要“解锁”。
2. 检查“策略与额度”：每笔金额、每天上限、gas 保留（默认 0.01 BNB）。
3. 在“设置 → 真实交易开关”输入确认语 `我已了解风险`，点“开启真实交易”。
4. 看板顶部会显示红色“真实交易”。随时可以点“切回模拟盘”或“⛔ 紧急停止买入”（停止后已有持仓的止盈止损照常进行）。

## 让它一直运行

- 最简单：保持终端开着运行 `./start.sh`。
- Docker：`docker compose up -d`（崩溃或重启电脑后自动拉起）。
- pm2：`npm i -g pm2 && pm2 start dashboard/server.mjs --name meme && pm2 save && pm2 startup`。
- 看板本身就是“管家”：扫描、买卖、AI 复评、X 接收等子程序退出后会在 5 秒内自动重启。

## 常见问题

**Q：模拟盘会花钱吗？** 不会。模拟盘不签名、不发送任何交易。唯一可能花钱的是你自己的 TwittrAPI 套餐和 OpenAI 调用。

**Q：为什么一直没买？** 正常。系统非常挑剔，绝大多数新币会被跳过。在“总览 → 最近的决定 / 热门币 AI 复评”能看到每个币被跳过的原因。消息先手需要监控的账号发帖、并且刚好有人发了对应的币。

**Q：看板打不开？** 确认终端里显示“看板已启动”，地址是 http://localhost:8787 。端口被占用可以在 `.env` 改 `DASHBOARD_PORT`。

**Q：忘了看板密码？** 停掉程序，删除 `data/auth.json`，重新启动后会让你重设密码（其他设置不受影响）。

**Q：忘了钱包密码？** 本地钱包无法找回密码，只能用助记词/私钥在别的钱包恢复。所以一定要抄好助记词。

**Q：扫描延迟很大？** 免费公共节点偶尔会慢或限流，程序会自动换节点。电脑睡眠/休眠也会导致落后，请让电脑保持唤醒。

**Q：数据存在哪里？** 全部在 `data/` 文件夹（设置、日志、决定记录、加密钱包）。密钥在 `.env`。这两个都不会被 git 提交。

**Q：怎么完全删除？** 先把钱包里的钱转走，然后删除整个文件夹。

## 文件结构

```
dashboard/        看板网页 + 进程管家（server.mjs）
src/core/         设置、路径、.env、钱包适配（模拟盘 / 本地加密 / 币安 baw）
src/meme/         新币扫描 detect、评分买卖 live、AI 复评 fastgrad、X 帖子入库、聪明钱 kol_watch 等
                  先手 V2：v2_monitor（监控打分）、v2_engine（过滤与打分）、resonance（共振）、gmgn_enrich（GMGN 只读数据）、
                  early_resonance（早期共振提醒，只提醒）、
                  v2_review（X 复评记录）、v2_autobuy（买入）、v2_tp_watch（止盈止损）、v2_daily_review（每日复盘）
src/x/            TwittrAPI 帖子接收（Pull API）
src/ft.mjs        各平台买卖路由（four.meme / GANG / Flap / PancakeSwap）
src/watch_gang.mjs、gang_fair.mjs、gang_newmode.mjs、gang_newpad.mjs   GANG 监控；platforms/ 为各发射台插件
src/gang_seed/    GANG 监控的默认规则（复制到 data/gang/）
scripts/          setup / doctor / selftest
data/             你的数据（自动创建，不提交）
```

---

## English (short)

24/7 BNB Chain meme-coin automation covering Flap, four.meme, GANG and PancakeSwap:
X-post sniping (TwittrAPI account monitoring → keyword/meme matching → scored buys), AI review of fast-graduating tokens
(OpenAI, optional; plus a program-verified "organic leader" path), smart-money/KOL bonus (sample list included), 先手 V2 (three-channel radar, hard filters, five-dimension score, resonance bonus, same-name leader rejection, X review before any buy, 24h age limit for GMGN trending tokens, take-profit / stop-loss, daily review; paper by default), optional GANG watchers
(curve-progress buys, fair-mint sniping, fly-pad alerts, new-mode alerts; off by default and simulation/alert-only unless you enable real trading AND GANG auto-trade), and automatic risk control
(score-tiered sizing, daily caps, tax/bot/concentration gates, take-profit, early-wallet-exit / curve-drop exits, post-graduation and time stops).

- **Paper mode by default** — nothing is signed or sent until you explicitly enable real trading in the dashboard.
- Install: `./start.sh` (or `npm install && npm run setup && npm start`), then open http://localhost:8787 and follow the setup wizard.
- Keys live only in your local `.env`; the wallet is a local encrypted keystore (or Binance Agentic Wallet). Dashboard binds to 127.0.0.1.
- `npm run doctor` checks your setup; `npm test` runs offline self-tests.

**Disclaimer:** for education/research only, not financial advice. You can lose everything. Use a small burner wallet.

License: MIT.
