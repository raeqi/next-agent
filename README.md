# 拾遗 · 一个不用开口，也能主动干活的个人 Agent

> 不必每次先发指令、再解释背景。
> 拾遗在你允许的范围内主动感知屏幕变化，理解你正在做什么，判断何时值得介入。
> 能提前准备的，先做好；需要你决定的，带着具体方案来找你。

这是一个**运行在自己 Mac 上、由屏幕变化驱动的主动式个人助手**。你不必先提出任务，它会主动发现可以帮忙的地方；也保留直接委派任务的入口。

主动介入始终遵守授权：允许观察不代表允许操作，当前实现范围与待验证能力见下文。

拾遗由三部分组成：

- 一只可以拖动、随时展开的原生桌宠；
- 一份由你决定的应用白名单，控制哪些应用可以观察；
- 一个后台执行入口，读取资料、分析内容、使用工具并交付结果。

产品方向见 **[产品说明](docs/proactive-agent/PRD.md)**；实现与验证边界见 [架构说明](docs/proactive-agent/ARCHITECTURE.md)。关于模型能力、常驻 Agent、人机协作与产品机会的背景判断，见 [趋势研究](docs/research-trends.md)。

## 怎么开始

不填 API key，拾遗就以**演示模式**启动：建议和后台任务都会出现，内容是事先写好的中文剧本。要体验真实的 Agent 能力，再把 key 填进项目根目录的 `.env`。

| | 演示 | 真实模型 |
|---|---|---|
| 你要做的 | 不填 API key，直接启动 | 在项目根目录把 `.env.example` 复制为 `.env`，填写下面三项，然后重启 |
| 会看到什么 | 建议和后台任务都会走通。回复是事先写好的中文剧本，用来把产品流程看完 | 同一套流程改由你的模型判断和交付 |
| 填哪里 | 不用填。桌宠和后台日志会标明「演示模式」 | `.env` 里的 `MODEL_API_KEY`、`MODEL_BASE_URL`、`MODEL_NAME` |

```sh
git clone https://github.com/raeqi/next-agent.git
cd next-agent
npm ci
npm start
```

不填 key 就是演示模式。只看后台、不打开桌宠：`npm run start:headless`。原生桌宠需要 macOS；Linux 上用 headless 即可把流程跑通。

要体验真实的 Agent 能力，填写 `.env`：

| 变量 | 作用 |
|---|---|
| `MODEL_API_KEY` | 你的 API key |
| `MODEL_BASE_URL` | OpenAI Chat Completions 兼容地址，按服务文档原样填写 |
| `MODEL_NAME` | 该服务上的模型 id。判断和执行可以分开：`MODEL_TRIAGE_NAME`、`MODEL_DRAFT_NAME`，不填就都用 `MODEL_NAME` |

| 服务 | `MODEL_BASE_URL` | `MODEL_NAME` 示例 |
|---|---|---|
| OpenAI | `https://api.openai.com/v1` | `gpt-4.1` |
| DeepSeek | `https://api.deepseek.com` | `deepseek-v4-pro` |
| Kimi（中国站） | `https://api.moonshot.cn/v1` | `kimi-k3.1-pro` |
| Kimi（国际站） | `https://api.moonshot.ai/v1` | `kimi-k3.1-pro` |
| 通义千问 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` |
| 智谱 | `https://open.bigmodel.cn/api/paas/v4` | `glm-4.7` |

DeepSeek 按当前文档填写：`MODEL_BASE_URL=https://api.deepseek.com`，`MODEL_NAME=deepseek-v4-pro`。更快、更便宜的是 `deepseek-flash`，适合机会判断，例如 `MODEL_TRIAGE_NAME=deepseek-flash`，起草仍用 `deepseek-v4-pro`。

模型 id 以各服务当前文档为准。不必声明供应商。已经在用 `SHIYI_API_KEY`、`SHIYI_PROVIDER`、`MOONSHOT_API_KEY`、`DEEPSEEK_API_KEY` 的环境会继续走真实模型。有 key 仍想看剧本时，加上 `DEMO_MODE=1`。

---

## 为什么做它

把事情交给 Agent，往往需要先想到「这件事可以交出去」，再把背景重新解释一遍。工作中的许多小事，就这样留在页面、文档和脑子里。

拾遗希望减少这一步：在你允许的范围里了解当前上下文，发现能帮忙的地方，并把建议、处理过程和结果放在一起。哪些应用能看、哪些操作能做，仍由你决定。

## 它怎么工作

以「核对正在看的材料，整理一份结论」为例：

```text
你打开一个应用
        │
拾遗首次发现 → 询问「看 / 不看」→ 保存你的选择
        │  允许后才读取前台页面
屏幕页面变化 → 主动理解上下文，判断是否需要介入
        │
        ├─ 分析与整理 → 准备解释、要点或文字结果
        ├─ 后台任务   → 读取材料、使用工具、生成结果文件
        └─ 界面操作   → 规划单步操作，按权限确认或执行
        │
展示结果、依据与检查说明
        │  缺少信息或执行失败时，说明卡点并允许补充重试
你查看结果，或继续交办下一件事
```

你也可以直接点「交给拾遗一件事」，不必等待主动建议。比如总结当前页面、分析指定材料，或用工具计算并核对结果。

- **先问能不能看**：设置只显示实际发现过的应用，未允许的应用不读取页面。
- **帮助不只来自待办**：报错排查、内容整理、事实核对、复杂页面和流程卡点，都可以成为建议的来源。
- **停留较久也可以轻量询问**：允许的应用连续在前台两分钟，可询问是否需要帮助；同一应用有冷却时间，不等于认定你遇到困难。
- **观察与操作分开**：允许观察，不代表允许点击或填写；闭眼、暂停和撤销观察会阻止操作。
- **任务要有结果，也要有卡点**：处理中展示进度，完成后提供结果文件；缺少资料或能力时明确说明，不用「记下了」代替执行。
- **旧建议需要复查**：来源页面变化后，重新检查再决定是否继续，避免照着旧信息办事。

## 现在可以看到什么

| 入口 | 可以做什么 |
|---|---|
| 桌宠 | 打开任务、暂停观察、拖动位置；支持关闭弹窗 |
| 在帮你盯的事 | 直接交办任务，查看进度、发现的建议与交付结果 |
| 任务与建议 | 按事项类型分析、交给后台执行或规划界面操作 |
| 它看到了什么 | 查看页面变化、本地过滤次数和模型判断记录 |
| 我的工作方式 | 查看、添加、编辑与停用工作规则 |
| 设置 | 选择应用观察范围、操作权限、材料目录、开口预算和每小时判断次数 |

## 当前边界

这是一个可运行的产品原型，产品说明中也包含尚未完成的目标能力。

- 感知主要来自前台窗口的本机文字识别，不是完整的视觉理解，也不能自动取得应用全部历史记录。
- 后台资料分析、工具计算与文件交付已通过真实模型测试；通用多步桌面操作尚未接入任务执行器。
- 界面操作目前支持单步点击与文本填写。真实辅助功能授权和桌面操作完整链路仍未验证通过，不能把模拟测试视为实际操作成功。
- 自动操作仅面向明确指定的文本控件；点击不因界面发生变化就被判为任务完成。
- 停留按应用计时，重复操作仍主要由页面文字推测，没有可靠的操作序列识别。
- 模型的自检说明不等于独立保证结果正确；创建定时任务也不等于提醒已经投递到桌宠。

## 模型与 API key 配置

不填 key 就能启动，走演示模式。真实调用的费用由 key 所属账户承担。项目不附带密钥，也不要求安装、登录额外的桌面 Agent 软件。

1. 演示：跳过 `.env`，直接 `npm start`。
2. 真实模型：把 `.env.example` 复制为项目根目录的 `.env`，填写 `MODEL_API_KEY`、`MODEL_BASE_URL`、`MODEL_NAME`（示例见上面的「怎么开始」），用 `npm run check:model` 测试连接，再重启。
3. 改 key、地址或模型后需要重新启动。

`.env` 已被 Git 忽略，不要把真实 key 写入源码或提交到仓库。已有的 `SHIYI_API_KEY`、`SHIYI_PROVIDER`、`SHIYI_TRIAGE_MODEL`、`SHIYI_DRAFT_MODEL`、`MOONSHOT_API_KEY`、`DEEPSEEK_API_KEY` 仍会读取；和新变量同时存在时，`MODEL_*` 优先。

页面文字会发送给配置的模型服务，本机 OCR 不等于内容全部留在本机。请按实际需要选择观察应用与可读材料目录。

## 本地运行与开发

<details>
<summary>展开安装、权限、配置和验证说明</summary>

### 安装与启动

需要 macOS 14+、Xcode Command Line Tools、Node.js 24.9+（包含 npm）。API key 不是启动条件：不填就是演示模式。首次安装需要网络；运行时部分扩展功能可能需要 pnpm。

```sh
git clone https://github.com/raeqi/next-agent.git
cd next-agent
npm ci
npm start
```

要换真实模型时，再 `cp .env.example .env`，填写 `MODEL_API_KEY`、`MODEL_BASE_URL`、`MODEL_NAME`，运行 `npm run check:model` 后重启。

启动后出现原生桌面浮窗，无需在浏览器打开。后台默认监听 `127.0.0.1:18746`。仅启动后台可使用 `npm run start:headless`。

### 系统权限

运行副本默认位于 `~/Applications/Shiyi.app`，只在源码变化时重建。首次构建会在登录钥匙串里放一张名为 **Shiyi Local Signing** 的本机代码签名证书（不需要管理员权限，也不会加入系统信任）。第一次签名时，钥匙串可能弹出一次「codesign 要使用密钥 Shiyi Local Signing」，选**始终允许**。之后重建都用这张证书，屏幕录制和辅助功能的授权会保留。

首次使用，在系统设置 → 隐私与安全性中，为这个运行副本开启屏幕录制；需要界面操作时，还需辅助功能权限。按系统提示退出并重开应用。如果系统设置里已经打开、应用却反复要求授权，多半是以前的临时签名留下的记录。在终端执行一次再重新允许：

```sh
tccutil reset ScreenCapture com.raeqi.shiyi
tccutil reset Accessibility com.raeqi.shiyi
```

已经有自己的签名身份时，可以设置 `SHIYI_SIGN_IDENTITY`。证书建不出来时会退回 ad hoc 签名，并在启动日志里写明：那样的话每次重建都会让授权失效。

不要同时启动构建目录、临时目录和安装目录中的多个副本。

### 配置

| 变量 | 默认值 | 说明 |
|---|---|---|
| `MODEL_API_KEY` | 空（演示模式） | 真实模型的凭据，写在项目根目录 `.env` |
| `MODEL_BASE_URL` | 空 | 真实模型的 OpenAI 兼容接口地址 |
| `MODEL_NAME` | 空 | 真实模型的 id；判断和执行共用 |
| `DEMO_MODE` | 空 | 设为 `1` 时，即使已有 key 也走演示剧本 |
| `MODEL_TRIAGE_NAME` | `MODEL_NAME` | 机会判断和操作规划模型 |
| `MODEL_DRAFT_NAME` | `MODEL_NAME` | 内容处理和任务执行模型 |
| `SHIYI_PORT` | `18746` | 本机后台端口 |
| `SHIYI_HOME` | `~/.shiyi` | 状态、配置与结果目录 |
| `SHIYI_NATIVE_APP` | `~/Applications/Shiyi.app` | 原生运行副本路径 |
| `SHIYI_SIGN_IDENTITY` | `Shiyi Local Signing` | 代码签名身份；设为 `-` 则用 ad hoc |

应用白名单、材料目录、暂停时间和打扰预算在桌宠设置中管理。操作分为只观察、操作前确认、指定控件自动填写，后两项仍需真实系统权限。

### 运行依赖与数据

官方 SDK 和匹配运行时作为 npm 依赖安装，版本与依赖树由 `package.json`、`package-lock.json` 固定，无需复制上游源码。运行时使用独立的 `SHIYI_HOME/runtime`，不沿用其他桌面软件的登录态。

模型读取已授权页面快照和配置的材料目录；结果写入工作区的影子目录。不要将局部快照视为实时全屏或完整历史。

### 开发与验证

```sh
npm test
node scripts/action-policy-test.mjs
npm run check:model
```

`npm test` 覆盖配置、演示模式、任务结果和本机接口鉴权。`action-policy` 检查任务按钮策略。这些都不需要 API key，也不调用真实桌面控件。模型连接检查需要有效 key，使用独立配置目录。修复后的锁文件依赖审计为零项漏洞；这不替代功能与权限验证。

| 目录 | 职责 |
|---|---|
| `native/` | 原生浮窗、应用发现、本机 OCR、辅助功能桥 |
| `daemon/` | 授权、页面分析、任务执行、操作检查与状态持久化 |
| `bridge/` | 模型运行时 SDK 适配 |
| `pet/` | 桌宠界面与任务动作策略 |
| `scripts/` | 启动、构建、连接检查与回归测试 |
| `docs/proactive-agent/` | 当前产品需求、架构与历史归档 |

本机接口只接受这一次安装自己的令牌。后台第一次启动时把令牌写到数据目录的 `token`（默认 `~/.shiyi/token`，权限 0600）。桌宠页面和原生端会自己带上；其他网页来源的请求会被拒绝。`/debug/last` 默认关闭，只有设置 `SHIYI_DEBUG=1` 才打开，并且同样要令牌。

</details>

不填 key 就是演示模式。真实模型的 key、接口地址和模型名写在项目根目录的 `.env`（由 `.env.example` 复制），不进入 Git。任意 OpenAI 兼容接口都可以。

## 权利与第三方许可

本项目使用 DSH 作为 Agent 运行时，通过 SDK 接入。DSH 上游采用 [MIT 许可证](https://github.com/deepseek-ai/deepseek-harness/blob/master/LICENSE)，相关版权与许可声明应按其要求保留；其他第三方组件仍适用各自的许可证。

本项目作者有权控制的原创代码、界面设计及产品文档保留相关权利，不因使用 DSH 而自动整体采用 MIT 许可。第三方代码及其修改部分应按实际来源和适用许可分别处理，本说明不覆盖或替代第三方许可。

如需将上述原创部分用于招聘评估以外的产品研发、分发或商业用途，请先与权利人另行书面确认。具体评估使用范围以双方确认的安排为准；本说明不表示接收方已经同意，也不撤回此前已合法授予的许可。
