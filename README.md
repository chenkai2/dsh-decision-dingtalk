# dsh-decision-dingtalk

> 给 DeepSeek Harness 加一条「决策通道」：任何一个会话停下来等你拍板时，把这张卡推到钉钉；你在钉钉回一句，它就接着干。

装上它以后不用再盯着侧边栏看哪个会话亮了黄点。审批、计划待审、提问会以机器人身份发到钉钉群（或私聊），工作台和钉钉**谁先答谁生效**。

## 它拦的是什么

| 事件 | 来源 | 推给钉钉的样子 |
| --- | --- | --- |
| 工具审批 | `approval/request` | 「🔔 需要你批准 · 会话名」+ 工具名 + 原因，回 `#a7k2 批准` / `#a7k2 拒绝` |
| 计划待审 | `user-questions/request`（`plan-review` 意图） | 「❓ 需要你决定」+ 选项，回 `#q2x9 1` 或 `#q2x9 批准` |
| 提问 | `user-questions/request` | 同上；没有选项时直接回文字就是答案 |
| 跑完了 | `turn/end`（`completed` / `max-tokens`） | 「✅ 跑完了」+ 耗时 + 结尾摘要（默认 5000 字），**不需要回复** |
| 跑挂了 | `turn/end`（`error`） | 「❌ 跑挂了」+ 错误原文 + 错误码 + 下一步建议，并 **@ 你**；失败不受「未读去重 / id 前缀 / 查不到会话」这些降噪规则限制 |
| 文本里的「待确认」 | 回合结束时最后一条回复（如「要不要我现在发版？」「待确认 等你拍板」） | 「💬 等你回一句」+ **该回合收盘那一段原文**（约 1200 字）+ 工作目录 + 会话名；你的答复会**作为一条新消息发进那个会话** |

它**不替你做决定**：只是把已经在等你的那张卡复制一份到钉钉，两侧同时可答。

第三行那类没有控件可挂：agent 只是把话问在文本里，然后回合结束。插件在 `turn/end` 时读最后一条回复，命中问句特征（问号结尾，或含「要不要 / 需要我 / 是否 / 请确认 / 待确认 / 等你拍板 / shall I / should I」这类措辞）就发一张卡——**卡里带该回合收盘那一段原文**，因为决策依据往往在问句之前；会话没有标题时用工作目录名兜底，不会只给一个 session id；你在钉钉回的整段文字会经 `sessionController.prompt` 当作一条普通用户消息写进那个会话。你在工作台里自己回一句，对应那张卡立即作废。

## 安装

```sh
# 从 npm（registry 由仓库根的 .npmrc 锁定到 registry.npmjs.org）
dsh plugin --profile web add @chenkai114/dsh-decision-dingtalk
# 或从本机源码
dsh plugin --profile web add /Users/chenkai2/data1/www/htdocs/dsh-decision-dingtalk
```

或在 **插件 → 添加插件** 里选这个目录。装完在 profile 的 `cordis.patch.yml` 里把 `decision-dingtalk` 那行的配置填上，重启 `dsh web`。

## 配置

```yaml
- id: decision-dingtalk
  config:
    target:
      kind: group        # group=群聊(openConversationId) | user=私聊(userId)
      id: oc_xxxxxxxx    # `dws chat search --query "群名"` 可以查
    push:
      mode: dws          # dws | webhook
      robotCode: dingxxxxxxxx   # 群机器人 code；也可用 $DINGTALK_CHAT_ROBOT_CODE
    read:
      mode: dws          # dws=以你本人身份轮询回复 | none=只通知不回收答复
      allowSenders: []   # 留空=目标会话里任何真人都能答；建议填上自己的 userId
    behavior:
      answerInChat: true # false = 只提醒，裁决仍在工作台
      requireToken: true # 回复必须带 #token
      textQuestions: true        # 也盯「文本里问的待确认」；false 只盯审批/提问控件
      textQuestionMinutes: 180   # 这类卡最多等多久（分钟后自动作废）
      completionNotify: true     # 跑完了也发一条（不需要回复）
      completionOnlyUnread: false  # 打开则只推「未读」的完成，判据同列表里的绿点
      completionMinSeconds: 10   # 只发跑超过这么多秒的轮次；0 = 每轮都发
```

`push.mode: webhook` 时改用群自定义机器人：填 `webhookUrl`（含 `access_token`），有加签就填 `signingKey`，此时不需要 `robotCode`，也不需要 `dws`。

配置没填全时插件**不会报错也不会挂**：它在日志里写一行 `not active yet: …` 并保持不激活，填好后重启即生效。

### 为什么默认落在群里而不是私聊

`dws chat message list --user <自己>` 读到的是「和自己的私聊」，读不到机器人单聊会话——所以私聊目标只能单向通知，回复收不回来。群聊两个方向都通，因此推荐建一个只有你 + 机器人的小群（`dws chat +chat-create --name "DSH 决策通道" --bots <robotCode> --yes`）当决策通道。

## 排查路由没挂上

设置页报 404 时，先看插件是否被 DSH 跳过（`engines.dsh` 与运行时版本不符会在加载时整包跳过），再看路由前缀：`/api/decision-dingtalk`。需要进程内细节时用 `DSH_DECISION_DINGTALK_TRACE=1` 启动，apply 会写 `/tmp/decision-dingtalk-trace.log`（哪个服务、走哪条路、注册时有没有抛错）。默认不写文件。

## 单条消息的长度上限

钉钉会**拒收**超长正文而不是自动截断，所以出站前统一过一道闸：`push.maxBodyChars`（默认 5500）以内原样发，超出就按行切到最后一行完整的内容，并在末尾加「…（超长已截断）」。完成卡的 `behavior.completionTailChars`（默认 5000）是正文截取长度，两者别设反。

## 卡片内容怎么变成文字

**围栏解析对齐 dsh-genui 的规则**（移植自它的 `fence-language.ts` / `fence-repair.ts`）：标签带尾标点（`` ```dsh-ui> ``）也认；表格的两种写错形态（`{"columns":[…],["rows":[…]]}` 与 `{"columns":[…],[[…]]}`）都会重写成正常 rows；JSON 括号少写/多写、尾部跟散文、键没有值，都会先修再解析。

回复里常有 ```dsh-ui 的结构化卡片（GUI 渲染成表格/键值/图表）。钉钉没有这个渲染器，所以发之前先翻译：`keyvalue` → 「· 键：值」，`table` → **Markdown 表格**（前后各留一个空行，钉钉才按表格渲染；紧贴标题会被压成带竖线的一段），`callout` → 标题 + 正文，`code` → 代码块（截 20 行），图表类 → 一行「（图表：标题，形状在工作台里看）」。解析失败的卡片省略成一行，不会把 JSON 原样贴进群里。

## 需求与权限

- `engines.dsh: ">=0.1.7-alpha.1 <0.4.0"`（含 0.3.x，含 0.3.0 正式版）。下限取**实际用到的 API** 里最晚出现的那个，而不是「注册路由用的那个」：

  | 依赖 | 最早出现的版本 |
  |---|---|
  | `turn/end`、`approval/request`、`ctx.fiber.entry`、宿主 `connection` | `dsh-v0.1.0-rc.7` |
  | `user-questions/request`、`sessionController.prompt`、`connection.fetch.register` | `dsh-v0.1.2-alpha.1` |
  | `configEditor.edit`（设置页保存） | `dsh-v0.1.7-alpha.1` |

  于是 `0.1.7-alpha.1` 起全功能可用（含设置页保存）；低于它的组合里，插件其余功能可用，只有「保存」会明确报错。
  上界 `<0.3.0` 是显式写的：caret 在 `0.x` 上只管一条小版本线（`^0.1.7` = `>=0.1.7 <0.2.0`），用它会把 `0.2.x` 挡在外面。
- **路由按服务可用性自动选择**：优先 `connection.fetch.register`（请求过 DSH 的 Cookie / Host / Origin 准入）；组合里没有该服务时退回 `webServer.register`（`auth: 'required'` + 本人校验）。因此注册 API 不再是版本门槛。
## 设置界面

设置 → 「等你决策 · 钉钉」：

- **环境检查**：`dws --version` 与 `dws auth status --readonly`（只读本地快照，不联网）——打开面板时先画表单，这项在后台补上；未安装或未登录会直接给出该跑的命令。
- **目标群 / 机器人**：从 `dws chat +chat-list`、`dws chat bot search` 现查现选，不用手填 id。
- **谁可以替你拍板**：从群成员列表里按名字勾选（`dws chat +chat-members-list`），不勾就是「这个群里任何真人」；不需要手填 openDingTalkId。
- **行为开关**：群里直接裁决、裸回复、文本待确认、完成通知、只在未读时推完成、子代理、轮询间隔。

### 需要决策时 @ 你

设置页开关「需要决策的卡片 @ 我」（`behavior.atOnDecision`，默认开）：只 @ **需要你拍板**的卡片——工具审批、提问、正文里的待确认；「跑完了」这类不需要回复的卡不会 @。

@ 的对象复用「谁在群里替你拍板」勾选的人（不勾就是任何人，此时不 @）。三种发送方式的支持度：

| 方式 | 能否 @ 你 | @ 的实现 |
|---|---|---|
| `dws`（机器人） | **能** | `--at-user-ids <工号>` + 正文 `@<工号>`；工号默认取 `dws auth status` 的 `user_id`，也可在 `push.atUserIds` 里显式指定 |
| `user`（本人身份） | **不能** | 卡片是你自己的钉钉账号发的，@ 自己没有意义；要 @ 就必须配一个机器人 |
| `webhook` | **不能** | 群自定义机器人拿不到你的工号 |

> **不设机器人就用不了 @。** 「以我本人身份」和 Webhook 都能把卡发出来，但都不会 @ 你——前者是因为发件人就是你，后者是拿不到工号。设置页在选这两种发送方式时也会直接写明这一点。

> `--at-open-dingtalk-ids` 在 dws 上**不生效**（参数被接受但钉钉不显示 @，读回也没有 `atOpenDingTalkIds` 元数据）；必须用 `--at-user-ids` 且正文含 `@工号`。

### 三种发送方式

| 方式 | 用的是什么 | 需要机器人 | 能读回复（群内裁决） |
|---|---|---|---|
| `dws` | `dws chat message send-by-bot --robot-code` | 需要 | ✅ |
| `user` | `dws chat message send`（**以你本人钉钉身份**） | 不需要 | ✅ |
| `webhook` | 群自定义机器人地址 | 不需要（但地址里的 token 必须有效） | ❌ 只能发 |

没有任何机器人时用 `user`：以你自己的账号发，回复也是你在回，裁决照常可用。插件会忽略自己发出去的那些卡片，不会把卡片当成你的回答。

### 发送失败：300005 token is not exist

Webhook 模式（群自定义机器人）的地址里 `access_token` 失效了。要么从「群机器人 → 你的机器人 → Webhook」重新复制**完整**地址（带 `access_token=`），要么在设置页把「发送方式」改成 `dws` 并选一个 robotCode。

其他常见码：`310000` 签名不匹配（signingKey 与机器人「加签」不一致，或没关加签）、`130101` 发得太快（每分钟 20 条）。

### 设置页报 forbidden / unauthorized / 404

| 状态 | 含义 | 怎么办 |
|---|---|---|
| **403**（文案是「没放行 …」） | 没过 DSH 的 Host/Origin 校验（比如用域名或非本机 IP 打开） | 用 `http://127.0.0.1:3080` 打开；或把在用的域名/IP 加进 `trustedHosts`（新版在 `connection` 行，**0.2.0 及以前在 `web-runtime` 行**）；或启动加 `--trusted-host <域名>` |
| **403**（文案是「不是以本人身份发起」） | 该请求带了一个非本人身份 | 用本人（owner）的浏览器会话打开 |
| **401 unauthorized** | 页面没有登录态 | 用终端打印的 `?token=…` 地址重新打开 |
| **404** | 插件路由没挂上 | 重启 dsh web；仍 404 把报错发我 |

### 完成通知的两种判据

- 默认（`completionOnlyUnread: false`）：`turn/end` + 时长门槛（`completionMinSeconds`）就发，简单直接。
- 打开后：改用宿主的会话读数状态（与左侧列表绿点同一套事实——`completedTurn > readTurn || manualUnread`）。只在**增量未读**时推，读者正看着的会话不推（2.5 秒宽限内被 acknowledge 就丢弃）；此时秒数门槛不参与判定。`manualUnread`（你手动标记未读）不会触发推送。
- 组合里没有 `sessionStatus` 服务时自动退回默认判据，不会变成「永不推送」。
- **测试发送**：当场验证通道，失败原因显示在页面上。

## 回复语法

- 审批：`#a7k2 批准` / `#a7k2 拒绝`（也认 同意 / 允许 / 通过 / ok / yes / 1，拒绝侧同理）
- 单选提问：`#q2x9 2`（序号）或 `#q2x9 灰度`（原文）
- 多选提问：`#q2x9 1,3`
- 没有选项的提问：`#q2x9 你的答案`
- 一张卡里有多问：`#q2x9 1; 今天上线`（每问一段，用 `;` 分隔）

默认 `behavior.requireToken: false`：**只有一张卡在等时，群里直接回一句就认**；同时有两张以上时必须带 `#token`，否则插件会回你一行「这条不是答复：现在有 2 张卡在等你（#a… #q…）」而不是静默吞掉。

`read.allowSenders` 要与 dws 实际回报的 id 对齐——它给的是 **openDingTalkId**（`DXiPwg5VW…`），不是 staffId（`11561`）；两个都填上最稳。填错时不再静默：日志会 warn 出这条消息实际携带的 id。

## 边界

- 读到 `sendType: robot` 或带 `messageAiSendFlag`（工具借你账号发的）的消息一律**不当答复**，避免 agent 自己跟自己对话。
- 子代理会话默认不推（`behavior.includeSubagents: true` 可开）。
- 免打扰时段（`behavior.quietHours`）内不推，请求留在工作台。
- 在钉钉裁决后，网页上那张卡可能要等你点一下才消失，点它不会有副作用（会提示已失效）——卡片由工作台自己维护，插件不去改它的状态。
- 只支持 macOS/Linux 上跑 `dsh web` 的场景；`dws` 未登录、机器人不在群里这类问题会在日志里给一行 warn，不影响会话继续运行。

## 开发

```sh
node --test test/
```

29 个用例覆盖回复解析、消息渲染、配置归一、静默时段，以及桥的核心竞争语义（聊天先答 / 工作台先答 / 无应答者 / 取消 / 只通知 / 白名单 / 子代理跳过）。

## 许可

MIT