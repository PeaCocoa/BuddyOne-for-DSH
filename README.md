# BuddyOne for DSH

> 包名/安装路径仍为 `dsh-workbuddy-bridge-go`（内部标识，不可改）；"BuddyOne for DSH" 是 DSH 面板显示的插件名。

把 **Buddy 账号里的模型**接进 **DeepSeek Harness**：扫码登录，本机跑一个
OpenAI 兼容端点，并把模型注册成 DSH 的 `workbuddy` provider。模型直接出现在 DSH 的
模型选择器里，不用手配 provider。

- **双平台原生入口**：同一份插件同时适配 **DSH-Go**（手机本机，`ctx.inject(['dshGo'])` 的
  Host 面板与胶囊）和 **原版 DSH Web/桌面**（浏览器 Client 半侧，`dsh.client` +
  `window.__ModuleLoader__`，侧栏「BuddyOne」入口 + 用量整页）。两端面板功能一致：
  账号/积分/守护/签到/每轮用量。浏览器端通过本地网关的**免 Key 只读端点** `/ui/snapshot`
  与动作端点 `/ui/action` 取数（loopback + origin 校验，快照绝不返回 API Key）。
- **零依赖、免构建**：纯 ESM，`main: lib/index.js`，`pnpm install` 都不需要（手机省心）。
  不声明任何 `@deepseek-ai/*` 依赖（`engines.dsh` 单独裁决兼容性，避免宿主升级事故）。
- **扫码登录**：不需要 WorkBuddy 桌面 App——这是它能跑在 DSH-Go 手机本机引擎里的前提。
- **一份代码三种形态**：DSH-Go 插件 / 本机 DSH 插件 / 云端沙盒里的独立网关。
- **Buddy 加油站签到**：每日自动签到领积分（幂等，一天一次），面板显示签到状态/连续天数，
  也可手动点「签到领积分」；登录后在输入框上方有「WB 积分」「WB 签到」两个胶囊。
- **积分守护**：按上游真实余额自动预警/拦截——已用 **70%** 或剩余 **≤100** 积分预警，
  已用 **98%** 或剩余 **≤20** 积分直接拦截请求（请求未发出、不花积分）；阈值可在
  `config.json` 的 `creditGuard` 里改，任一阈值设 `0` 即关闭该项，`enabled:false` 整体关闭。
- **价格标签 + 思考深度**：模型名自动带上游实时倍率与折扣，如 `DS-R1 ×0.03【夜】`
  （免费模型显示 `【免】`、不写倍率）；`DeepSeek` 简写为 `DS`。倍率/折扣直接读上游
  `/v3/config` 的 `credits` 与控制台的 `badge:` 标签，**不存本地价表、刷新目录不会失效**。
  每个模型按上游 `supportedEfforts` 注册 DSH 推理档位，选择器里即可切深度（各模型档位不同）。
- **用量面板（独立）**：插件页新增「用量」面板，显示积分余额/守护状态、签到状态，以及
  **每轮对话消耗**（时间/模型/token/积分）和**各模型每百万 Token 积分消耗**（本地实测余额差均值）。
  每轮在请求前后各读一次余额取差值记账；**并发的多轮只记 token、不记积分**（避免差值串扰），
  最多保留最近 200 条，存在 `usage.json`。桥接层强制注入 `stream_options.include_usage`，
  确保上游稳定回传 token 数（不依赖 DSH 客户端是否带该字段）。
- **DSH-Go 原生界面**：两个面板——「BuddyOne」（账号/模型数/接口/站点/登录入口）和「用量」
  （积分/签到/用量统计）+ 登录后两个胶囊（查积分、每日签到）；未登录时胶囊隐藏。

---

## 一、扫码登录到底是怎么做到的

不是 OAuth 那种「设备码 + user_code + verification_uri」的 RFC 8628 流程，而是
**WorkBuddy / CodeBuddy CLI 自带的 plugin auth 状态机**（社区实现里叫 `direct` 模式）。
四个请求就能拿到一对 token：

| 步骤 | 请求 | 返回 |
|---|---|---|
| 1. 发起 | `POST {站点}/v2/plugin/auth/state?platform=CLI`，body `{}` | `{code:0,data:{state,authUrl}}` |
| 2. 扫码 | 人用微信扫 `authUrl` 里的二维码，在手机上确认 | 站点把该 `state` 标记为已授权 |
| 3. 换 token | `GET {站点}/v2/plugin/auth/token?state=<state>` | 未确认：`{code:1}`；已确认：`{code:0,data:{accessToken,refreshToken,expiresIn,domain}}` |
| 4. 查账号 | `GET {站点}/v2/plugin/login/account?state=<state>`，带 `Authorization: Bearer <accessToken>` | `{code:0,data:{uid,enterpriseId,nickname}}` |

请求头要像官方 CLI（缺了会被拒）：

```
content-type: application/json
x-requested-with: XMLHttpRequest
origin: https://www.codebuddy.cn          # 国际版是 https://www.workbuddy.ai
referer: <origin>/
user-agent: CLI/2.137.1 CodeBuddy/2.137.1
x-codebuddy-request: 1
accept-language: zh-CN
```

续期是另一个端点，**只有它带 refresh token**（聊天请求绝不带）：

```
POST {站点}/v2/plugin/auth/token/refresh
x-refresh-token: <refreshToken>
x-auth-refresh-source: workbuddy
```

**为什么这样就能在手机上用**：`authUrl` 就是一个普通 https 页面，手机浏览器/微信直接打开
就行；整个流程不需要任何本地可执行文件、不需要读桌面 App 的加密凭据文件、不需要 Electron
派生密钥。所以一台 Android 手机（DSH-Go 内置 Ubuntu 引擎）或一台云端沙盒都能独立完成登录。

凭据落在 `~/.dsh/workbuddy-bridge-go/auth-<realm>.json`（0600），换站点就是另一份文件。

---

## 二、装到 DSH-Go（手机本机）

DSH-Go 的插件本质上就是一个 **npm 包目录**：`dsh plugin --profile <name> add <包|路径>`
把插件按 pnpm 装进 profile（**App 启动引擎用的 profile 叫 `web`**）。三条路：

### 2.1 从本地目录装（开发中 / 还没发布时最常用）

**网页版插件页**（DSH-Go → 引擎 → 插件 → 安装）里可以直接填**本地绝对路径**：

```sh
# 1) 插件目录放进本机环境（App 引擎的家目录是 /root）
mkdir -p /root/.dsh/dsh-go/plugins
cp -r /path/to/dsh-workbuddy-bridge-go /root/.dsh/dsh-go/plugins/

# 2) 插件页的输入框填引擎那台机器上的绝对路径
#    /root/.dsh/dsh-go/plugins/dsh-workbuddy-bridge-go
```

或者在终端里（等价于插件页填的内容）：

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-workbuddy-bridge-go
```

本仓库提供两个现成的安装物：**`dsh-workbuddy-bridge-go-0.1.0.zip`**（解压后填目录路径）与
**`dsh-workbuddy-bridge-go-0.1.0.tgz`**（不解压，直接填 tarball 路径）。详见 [`INSTALL.md`](./INSTALL.md)。

规矩（DSH-Go 官方插件约定）：

| 事项 | 行为 |
|---|---|
| 安装方式 | 装的是**指向这个目录的链接**——目录要留着，删了插件就起不来 |
| 生效时机 | 装上即生效，**不用重启引擎**（`dsh web` 运行中 `add`，几秒内 App 就拿到新清单） |
| 改了 `package.json` 的 `dshGo` | 桥接按文件修改时间自动重读，App 下次拉清单就是新的 |
| 改了 `lib/` 的代码 | **必须重启引擎**（App 的「引擎」页）；卸载再装不会重载已载入的代码 |
| 卸载 | `dsh plugin --profile web remove dsh-workbuddy-bridge-go` |
| 版本门槛 | `engines.dsh` 不满足时 DSH 会拒装并说明原因 |

手机存储里的文件夹：拷到手机「下载」目录，在 **设置 → 打开「访问手机文件」** 后，本机环境里是
`/sdcard/Download/`，再 `cp -r` 到 `/root/.dsh/dsh-go/plugins/`。

### 2.2 从 npm / GitHub 装

```sh
dsh plugin --profile web add github:<owner>/dsh-workbuddy-bridge-go
dsh plugin --profile web add dsh-workbuddy-bridge-go   # 已发布到 npm
```

发布后要在 App 的插件市场里被搜到，需要四件独立的事都成立：npm 已发布 → dshfind 发现索引
有条目 → 官方市场索引有条目 → App 能安装。详见 DSH-Go 官方《发布与上架》一文与本仓库的
`package.json`（`keywords` 要带 `dsh-plugin` / `dsh-bundle`，`repository` 要回链公开仓库）。

### 2.3 让 App 里的 agent 写

DSH-Go 会把 `dsh-go-plugin` 技能装进本机引擎的 `$DSH_HOME/skills/`，直接在对话里说
「输入框上面加个按钮，把剪贴板译成英文」这类需求，它会照规矩写插件、自查并安装。

### 装好后怎么用

1. 打开插件详情 → **设置** → **扫码登录**（登录入口一直在面板里；未登录时不显示胶囊）；
2. 弹出微信扫码页 → 扫码确认；
3. 登录成功后，输入框上方出现 **「WB 积分」「WB 签到」** 两个胶囊：点积分胶囊查余额，点签到胶囊领当日积分；
   同时插件会自动完成当天签到（幂等），面板里能看到签到状态、连续天数和今日积分；
4. 插件自动刷新模型目录，并把 `workbuddy` provider **注册进 `llm-pi-ai` 的实时 settings**
   （`ctx.settings.mutate('llm-pi-ai', …)`，和网页「设置 › 模型」页走同一条路）——模型选择器
   里立刻出现分组，**不用重启引擎**。同时把同一份配置写进当前 profile 的
   `$DSH_HOME/profiles/<profile>/cordis.patch.yml`，供下次启动时恢复。
   > 只写 patch 文件是**不够**的：`llm-pi-ai` 默认休眠，它的路由只认 settings section；
   > 必须经 settings 服务写入才会即时注册到选择器。这一步正是修复「面板有模型、选择器没有」的关键。
5. 插件页有 **BuddyOne** 与 **用量** 两个面板：BuddyOne 面板显示站点、账号、模型数、接口；
   **用量面板**显示剩余积分/守护状态、签到状态、最近每轮对话消耗与各模型每百万 Token 积分消耗。

**模型怎么选**：登录后模型会自动出现在输入框的**模型选择器**里，分组名是
`WorkBuddy 国内版 (预积分计费)` / `WorkBuddy 国际版 (预积分计费)`。直接选中某个模型即可对话，
请求会经本机的 `127.0.0.1:37321/v1` 转发到 WorkBuddy，用的是你刚扫码登录的额度。

如果你是在终端用 `node wb-bridge.mjs login` 登录的（独立进程），插件进程最多 5 秒后会
自动检测到登录并拉取目录与积分。若面板模型数长时间为 0，点一下面板里的 **「刷新」** 按钮
即可立即重新拉取。

> - 插件本身**不注册** `registerConfigurableProviders`，所以它不会出现在「设置 › 模型」的
>   provider 列表里（那里没有可编辑字段）；模型只出现在选择器与面板中。
> - 登录态与积分是两回事：能登录不代表一定能读到积分——企业版账号与个人版走不同的计费接口，
>   若你的账号没有积分/套餐，面板积分会显示为空，但模型仍可正常使用（按上游实际额度结算）。

## 三、装到本机 DSH（桌面）

```sh
# 从本地目录（开发中）
dsh plugin --profile web add /绝对路径/dsh-workbuddy-bridge-go

# 从 npm / GitHub
dsh plugin --profile web add github:<owner>/dsh-workbuddy-bridge-go
dsh web
```

行为完全一致；没有 DSH-Go 桥接时插件照常工作，只是少了原生面板与胶囊。
桌面版同样遵守「改 `lib/` 要重启、`dshGo` 清单自动热读」这两条。

## 四、跑在云端沙盒 / 普通服务器（不装 DSH）

同一份代码当独立网关用：

```sh
node bin/wb-bridge.mjs login     # 打印扫码链接，等你扫
node bin/wb-bridge.mjs status    # 看账号、模型数、端点与 API Key
node bin/wb-bridge.mjs serve     # 起 OpenAI 兼容端点（默认 127.0.0.1:37321）
```

或用 Docker（见 `Dockerfile`）：

```sh
docker build -t dsh-workbuddy-bridge-go .
docker run -d --name wb-bridge -p 37321:37321 -v wb-state:/state \
  -e WORKBUDDY_BRIDGE_GO_HOME=/state dsh-workbuddy-bridge-go serve
docker exec wb-bridge node bin/wb-bridge.mjs login
```

再把客户端指过来：

```bash
curl http://127.0.0.1:37321/v1/chat/completions \
  -H "Authorization: Bearer $API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"<模型 id>","messages":[{"role":"user","content":"你好"}]}'
```

手机客户端（Chatbox / Enchanted / OpenCat 等）：API Host = `https://你的域名`，
API Path = `/v1/chat/completions`，API Key = `wb-bridge.mjs key` 打印的值。

> 端点只绑 `127.0.0.1`。要对外暴露就用同机反代（Caddy/Nginx）并把 Host 改写回
> loopback；**不要**加 `basic_auth`——它会占用 `Authorization` 头，跟网关的 Bearer 校验冲突。

---

## 五、它怎么把模型注册进 DSH

`llm-pi-ai` 适配器默认是**休眠的**：零路由、选择器里不显示任何模型，直到一个 `llm-pi-ai`
settings section 提供 provider profiles——这正是网页版「设置 › 模型」页做的事。所以插件注册模型走**两条路，缺一不可**：

1. **即时生效**：`ctx.settings.mutate('llm-pi-ai', [{ op: 'set', path: ['providers', 'workbuddy'], value }])`
   写入 llm-pi-ai 的 volatile settings，路由当场注册，模型选择器立刻出现分组。
2. **重启持久化**：把同一份 profile 写进**当前 profile 的 patch 层**
   （`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）的 `llm-pi-ai` 行 `providers` 字典，
   供引擎重启后恢复。

> 只做第 2 步不会让运行中的选择器出现模型——这是「面板显示 16 个、选择器却是空的」的根因。

写入 patch 时，插件**合并**进已有的 `llm-pi-ai` 行（而不是再插一行同名行，那样会把你自己的 provider 整块顶掉），
只动一个带标记的受管块；标记有歧义时**拒绝写入**而不是猜：

```yaml
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      deepseek:            # ← 你自己的 provider 原样保留
        apiKeyEnv: DEEPSEEK_API_KEY
        ...
      # >>> generated by dsh-workbuddy-bridge-go — do not edit this block
      workbuddy:
        displayName: "WorkBuddy 国内版 (预积分计费)"
        apiKeyEnv: WORKBUDDY_PROXY_KEY
        api: openai-completions
        baseURL: "http://127.0.0.1:37321/v1"
        models:
          - id: "deepseek-v4.1-flash"
            name: "Deepseek-V4.1-Flash"
            input:
              - "text"
              - "image"
            contextWindow: 1000000
            maxTokens: 128000
      # <<< generated by dsh-workbuddy-bridge-go
```

`apiKeyEnv` 指向的 `WORKBUDDY_PROXY_KEY` 由插件在启动时写进进程环境（值就是
`~/.dsh/workbuddy-bridge-go/config.json` 里的 `apiKey`，首次运行自动生成）。
若你的 DSH 版本要求凭据必须来自凭据存储，再执行一次：

```sh
dsh credentials set WORKBUDDY_PROXY_KEY "$(node bin/wb-bridge.mjs key)"
```

profile 名取 `DSH_PROFILE` 环境变量，默认 `web`（DSH-Go 与 `dsh web` 都是它）。

---

## 六、上游协议里踩过的坑（都已在代码里处理）

| 坑 | 处理 |
|---|---|
| 请求必须像官方客户端 | 三段式 UA（`WorkBuddy/x.y.z <平台>/x.y.z CLI/y.z`）+ `X-User-Id` / `X-Enterprise-Id` / `X-Domain` / `X-Product: SaaS` |
| 国际版网关校验渠道身份 | 每请求现生成 `X-Trace-ID`（32 位 hex）+ 4 个 `X-Conversation-*` UUID（仅 global 注入，CN 保持实测通过的形态） |
| CN 网关按**正文**风控 | 手机 DSH-Go 的 system 开头实测为两句身份声明 + `@` 路径说明 + 产品名，都是独立 `11128` 指纹，逐条中和：① 两个身份句式 `You are an AI agent powered by …` 与 `You are a coding agent powered by …` → 句中插逗号 `agent, powered by`；② `@` 路径 A 句改写；③ `Relative paths resolve from the workspace root` 改写；④ 产品名 `DeepSeek Harness` → 中性代称 `this harness`（**不能用零宽空格**——上游会归一化掉，仍认出原文）。改写作用于**所有角色消息**（指纹会藏进 user/tool/运行时上下文/历史），但路径语境与用户真实提问一个字节不改 |
| `reasoning_effort: "off"` 被拒 | wire 层删掉该字面量（选器里仍显示 Off，语义是"不发档位参数"） |
| `tool_choice` 对象 | 转成上游要字符串写法 |
| `developer` 角色 | 转成 `system` |
| 模型清单 | `/v3/config` 里 `cli` agent 的名单 ∩ 可服务的行；`live → saved → fallback` 降级 |
| 积分 | 上游 SSE 末帧的 `credit` 是服务端算的真值，**不做本地 token×倍率估算** |

---

## 七、文件位置与配置

| 东西 | 位置 |
|---|---|
| 插件状态（配置、凭据、目录） | `$WORKBUDDY_BRIDGE_GO_HOME`，默认 `~/.dsh/workbuddy-bridge-go/` |
| 凭据 | `auth-cn.json` / `auth-global.json`（0600） |
| 配置 | `config.json`（`realm`、`port`、`apiKey`、UA 版本号、`creditGuard` 积分守护阈值） |

`creditGuard` 默认值（改完重启引擎生效）：

```json
"creditGuard": {
  "enabled": true,
  "warnRatio": 0.7, "warnCredits": 100,
  "blockRatio": 0.98, "blockCredits": 20
}
```

- `warnRatio`/`blockRatio` 是**已用**额度占比（需要上游返回套餐总额才算得出；算不出时只看剩余绝对值）。
- `warnCredits`/`blockCredits` 是**剩余**积分阈值。四条任一命中即触发（OR）。
- 阈值设 `0` 关闭该项；`enabled:false` 关掉整个守护。积分读失败时**放行**（不因计费接口抖动而拒答）。
| 实时注册 | `ctx.settings.mutate('llm-pi-ai', …)` → volatile settings（选择器即时生效） |
| provider 补丁 | `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 的受管块（重启持久化） |

环境变量：`WORKBUDDY_BRIDGE_GO_HOME`、`DSH_HOME`、`WORKBUDDY_CHAT_BASE_CN` /
`WORKBUDDY_CHAT_BASE_GLOBAL`（换站点或指向自建网关时用）。

---

## 八、验证

```sh
node --test test/*.test.mjs        # 102 项：扫码/目录/对话/补丁 + 价格标签/思考深度 + 积分守护 + 用量面板 + 浏览器 UI 端点与 Client 契约
```

DSH-Go 官方校验（需要 DSH-Go 仓库里的 sdk/plugin-kit）：

```sh
node <dsh-go>/sdk/plugin-kit/bin/check.mjs . --load
# dsh-workbuddy-bridge-go 0.2.0
#   原生界面能显示（胶囊 2 · 面板 2）
#   已加载宿主半侧：3 项可用
#   视图 workbuddy · session.tab · zh-CN（面板）：能显示   （其余 5 个位置同样通过）
#   视图 usage · session.tab · zh-CN（面板）：能显示
```

原版 DSH Web/桌面的 Client 半侧（`client.js`）已通过契约测试，但**未经真机视觉验证**：
需在装有 DSH 0.2.3+ / 0.3.x 的机器上实际安装并打开侧栏「BuddyOne」入口确认渲染。
若网关端口不是默认 `37321`，可在浏览器控制台执行
`localStorage.setItem('wb-bridge-gateway', 'http://127.0.0.1:<你的端口>')` 后刷新。

```sh
# 原版 DSH（桌面/Web 通用）安装后，浏览器端由 dsh.client 清单自动加载，无需额外命令
```

---

## 九、边界

- **非官方**：与腾讯、WorkBuddy、DeepSeek 均无关联。仅供个人学习与研究，自用账号自用规模。
- **账号合规**：复用登录态调用后端，可能触碰 WorkBuddy 服务条款，风险自负。
- **额度共享**：手机与电脑用同一个账号就是同一个积分池；插件侧有 `creditGuard`（按真实余额预警/拦截，
  默认 70%/100 预警、98%/20 拦截）这道闸，改 `config.json` 的 `creditGuard`。
- **风控**：上游对渠道身份与正文都做校验，官方插件处理过的坑这里也处理了，但上游随时可能改。
- **国际版模型目录**来自 App 侧接口，上游一改就可能失效。
- 插件**不做**对话日志（默认），也不把请求体写盘。

## 许可

MIT。参考与致敬：官方 [`dsh-workbuddy-bridge`](https://github.com/dsh-plugin-lab/dsh-workbuddy-bridge)
（协议细节与上游行为的事实来源）、社区
[`workbuddy_to_deepseek`](https://github.com/ghoustghoust/workbuddy_to_deepseek)（device 直连模式）、
[`workbuddy2api`](https://github.com/Sliverkiss/workbuddy2api)（上游协议参照实现）、
[DSH-Go](https://github.com/ccch1mneyyy/dsh-Go)（原生插件 SDK）。
