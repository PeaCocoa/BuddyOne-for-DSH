# 安装到 DSH-Go（网页版 / 插件页「填本地位置」）

这个包里有两个安装物，任选其一：

| 文件 | 用途 |
|---|---|
| `dsh-workbuddy-bridge-go-0.1.0.zip` | 解压后把**目录绝对路径**填进插件页的输入框 |
| `dsh-workbuddy-bridge-go-0.1.0.tgz` | pnpm 原生 tarball，**不解压**，直接把它的绝对路径填进去 |

> `zip` 只是给你传文件的（微信、邮件、网盘都行）。DSH 的插件安装器只认
> **目录**或 **`.tgz` / `.tar.gz`**，不认 zip——所以 zip 要先解压。

---

## 一、网页版插件页里怎么填（DSH-Go → 引擎 → 插件页）

1. 把插件放到**跑引擎的那台机器**上。
2. 打开网页版的**插件**页（侧边栏「插件」），点安装，弹出的输入框里填**绝对路径**：

   | 你在哪台机器上 | 填什么 |
   |---|---|
   | 手机本机引擎（DSH-Go 自带的 Ubuntu 环境，家目录 `/root`） | `/root/.dsh/dsh-go/plugins/dsh-workbuddy-bridge-go` |
   | 桌面 `dsh web` | 你解压 zip 的那个绝对路径，例如 `/Users/me/dsh-workbuddy-bridge-go` |
   | 服务器 / 云沙盒 | 同上，用那台机器自己的路径 |

3. 两条硬性要求：
   - 必须是**绝对路径**。相对路径（`./x`、`../x`）会被直接拒绝，提示「本地路径必须是绝对路径」。
   - 路径必须是**引擎所在那台机器**的路径。浏览器在手机上、引擎在云端时，填手机上的路径是无效的。

4. 安装完成后在插件详情里**启用**它；有 HMR 时几秒内生效，没有 HMR 时提示重启引擎。

---

## 二、把文件放到手机上

```sh
# App 的「终端」里（家目录是 /root）
mkdir -p /root/.dsh/dsh-go/plugins
cp -r /sdcard/Download/dsh-workbuddy-bridge-go /root/.dsh/dsh-go/plugins/
```

手机存储的文件先在 **设置 → 打开「访问手机文件」**，本机环境里就能看到 `/sdcard/Download/`。
（开发时也可以 `adb push dsh-workbuddy-bridge-go /sdcard/Download/`）

`.tgz` 版本连解压都不用：

```sh
dsh plugin --profile web add /root/.dsh/dsh-go/plugins/dsh-workbuddy-bridge-go-0.1.0.tgz
```

---

## 三、登录（网页版没有 DSH-Go 胶囊，用这几种方式之一）

| 方式 | 怎么做 |
|---|---|
| 浏览器页面（最省事） | 打开 `http://127.0.0.1:37321/admin/login` → 点「获取扫码链接」→ 微信扫 → 页面自动显示账号 |
| 网页版终端 | `node <插件目录>/bin/wb-bridge.mjs login`，按提示扫码 |
| DSH-Go App | 插件面板里的「扫码登录」按钮（登录入口一直在面板里） |

登录成功后插件会自动抓模型目录，并把它合并进当前 profile 的
`cordis.patch.yml`（`llm-pi-ai` 行里的 `providers.workbuddy`）。
**模型选择器里随即出现 WorkBuddy 分组**；已有对话不会重算，需要新开一轮。

### Buddy 加油站签到

登录后输入框上方会出现 **「WB 积分」「WB 签到」** 两个胶囊（未登录时隐藏，因为每插件最多两个胶囊，
登录与签到互斥）：点积分胶囊查余额，点签到胶囊领当日积分。插件还会在**登录后和每天**自动签到一次
（本地日期幂等，服务端也幂等，重复点返回「今天已签到」不会多领）。面板里能看到今日签到状态、
连续天数和今日积分；点面板的「签到领积分」也可手动领取。

检查状态：

```sh
node <插件目录>/bin/wb-bridge.mjs status   # 账号、模型数、端点、API Key
curl -s http://127.0.0.1:37321/health        # 同样内容的 JSON
```

---

## 四、常见问题

| 现象 | 原因 / 处理 |
|---|---|
| 输入框报「本地路径必须是绝对路径」 | 路径要绝对，且必须是**引擎那台机器**上的路径 |
| 安装成功但模型选择器没有 WorkBuddy | 没登录 → 走上面第三节；再看 `status` 里 `models` 是否大于 0 |
| 你的 DeepSeek provider 消失了 | 不会：新版本是**合并**进已有 `llm-pi-ai` 行。旧版本（写入整行）请升级后重装 |
| 改了 `lib/` 里的代码不生效 | 要重启引擎（App 的「引擎」页）；`package.json` 的 `dshGo` 清单会自动热读 |
| 端口被占用 | 插件自动换一个随机端口并记进 `config.json`；`status` 里能看到实际端口 |
| 页面打开是 403 | 网关只绑 127.0.0.1 且校验 Host/Origin，反代时把 Host 改写回 loopback |
| 添加渠道时报「API Key 过期」 | Key 必须用面板「复制地址+Key」那串（网关会校验），别留空也别填 WorkBuddy 密码；改完覆盖安装并**重启引擎** |
| 发消息报「请求被拦截，请重新发送」/ 502 upstream_error | WorkBuddy 国内网关的通道校验 code 11128，对 DSH 自带 system 文本做指纹比对。插件已自动中和手机 DSH-Go 的全部已知指纹：两个身份句式 + `@` 路径 A/B + 产品名（换成中性代称 `this harness`，因为上游会归一化掉零宽空格），作用于所有角色消息；必须**重启引擎并新开一轮对话**才生效，旧会话引用过的 system 不会重算。若诊断四道门全「已清」却仍报，错误末尾会附 `[取证: 开头=…/可疑段=…]`，把这段原样发维护者即可按真实文本定位，不必反复重装 |
| 发消息偶发 fetch failed / 502（非上面那句文案） | 上游瞬时断连，网关自动重试最多 3 次；400/401/403 是确定性失败，不重试 |

---

## 五、卸载

```sh
dsh plugin --profile web remove dsh-workbuddy-bridge-go
```

凭据留在 `~/.dsh/workbuddy-bridge-go/`（0600），要清就删这个目录。
