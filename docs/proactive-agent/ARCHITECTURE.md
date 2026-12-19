# 拾遗：通用桌面架构

版本 v0.2 · 2026-11-11。产品范围见 PRD.md；历史设计见 archive/ARCHITECTURE-v0.1.md。

## 产品目标与触发方式

架构服务于「不用开口，也能主动干活」：以授权应用的屏幕变化为触发，串起感知、上下文理解、介入判断、准备结果与按权限执行。直接委派是补充触发源，不是主动帮助的前提。当前建议与委派执行器尚未完全统一，不代表已有通用多步桌面自主执行能力。

## 运行结构

native/Shiyi.swift 的 NSPanel + WKWebView 承载 pet/ 界面。原生端报告前台应用，用 ScreenCaptureKit 截取白名单里的前台窗口（macOS 14+；没有屏幕录制权限就跳过），再做本机 Vision OCR，带本机令牌 POST /focus、/observe 给 daemon/main.mjs。界面用同一令牌订阅 /events，向 /action 提交用户操作。

后台默认开发端口18746。scripts/start-desktop.sh 编译后把运行副本放到固定 ~/Applications/Shiyi.app，仅源码变化时重建。源码哈希写在数据目录的 source.sha256，不放进已签名的 bundle。数据默认 ~/.shiyi，SHIYI_HOME 可隔离。当前会话运行目录 /tmp/shiyi-desktop-live 为测试环境，不是正式安装方案。

## 感知与建议

store.mjs 持久化 config.apps（on/off）、discoveredApps、appNames；仅实际发现应用进入设置。perceive.mjs 把已知对话应用标成 chat、文档应用标成 doc，其余是 other。这只影响判断时的说法，不决定能不能观察。文档路径读取辅助函数已存在，但未接通通用观察主流程。

main.mjs 将 OCR 按阅读顺序转换为文字，写 context/<bundle>.txt。页面变化先做本地比较：去掉时间、日期、纯数字、未读角标和过短碎片，滚动带回的已见行不算新内容。新内容不足配置字数（默认 40）不调用模型；够长则等页面稳定（默认 4 秒）后才交给 agent.judgeOpportunity，新增文字是判断焦点，整页仍作上下文。聊天应用只在会话区出现新消息时判断。自动判断另有每小时上限（默认 20，与开口预算分开）。pages 保存内存快照。应用前台停留定时器独立于画面变化触发询问；只对允许应用运行，受冷却与打扰预算限制。

没有单独的聊天承诺台账，也不按某个应用的版式做兑现检测。页面里出现的后续事项和其他帮助机会一样，成为 opportunity 卡片。准备结果调用 reviewContext，写当前 shadow 工作目录下 <id>/看法.md。用户确认后的后台执行进入 tasks，由 executeTask 完成。

## 行为信号：跨软件三层管道

行为信号不绑定应用名或文件格式。native/Shiyi.swift 对任意前台应用统计安全事件：窗口切换、鼠标按下/拖动/松开、⌘Z / ⇧⌘Z、⌘C / ⌘V，以及剪贴板 changeCount。不记录原始按键字符。输入监测和辅助功能都是可选权限；不授权时页面观察照常。

daemon/behavior.mjs 在滚动时间窗里识别三类信号：两个窗口来回切换或连续复制粘贴、同一窗口高频拖拽/点击或同类撤销摩擦、剪贴板短时间多次变化且结构相近。拖动过程中不开口；停手约 3 秒或切到窗口边界后才继续。用户当天忽略过的窗口或文档不再提。

信号成立后才取证，成本从低到高：行为摘要、脱敏后的剪贴板片段、已有 OCR 摘要、AXDocument 本地路径。文本和剪贴板不够时才附带少量关键帧元信息。疑似密钥、密码、token、卡号整段跳过。

证据包交给模型判断是不是重复机械活。看不清或属于正常创作就忽略。可以帮忙时只给一个方案，并按数据形态执行：clipboard_batch 在用户点头后写入剪贴板并可撤回；file_copy_transform 只改 `…-拾遗副本`，再次确认才替换原件并留下 `…-替换前`；guided_plan 只给步骤，不代点。宿主不执行模型给出的任意命令。

## 委派任务

/action add-task 创建任务并调用 startTask → executeTask。Harness 主模型在工具循环中执行任务，事件回传更新进度。工作目录为 shadow/，任务只应写 <id>/，不是重复写 shadow/<id>/。

产物为计划.md、结果.md、任务状态.json。宿主检查状态枚举、交付文件存在与文件名范围、验证说明；这不等于独立证明模型所有论断正确。completed/blocked 结果以 task-result 卡呈现；异常为 failed，可补充后重试。重启将遗留 running 任务标为 blocked，将 working 建议标为 failed。

委派执行器没有桌面操作工具集成，不应绕过 actions.mjs；现阶段需要桌面多步交互时返回阻塞。任务中的网络和文件边界部分依赖提示词及 Harness 沙箱，尚不是完整宿主级工具白名单。

## 原生操作与验证

actions.mjs 通过 Shiyi --inspect / --execute 读取 AX 控件或执行 setValue / press。config.operations 为 off/ask/auto，autoTargets 为允许自动填写的控件名称。

宿主复查观察状态、暂停、权限、快照摘要、控件角色和允许操作。自动操作仅允许具名文本框，密码框禁止。危险按钮标题过滤仅为有限防线，不构成通用语义安全保证。执行后读取目标角色、标题、文本值验证；press 保留 unverified。state.audit 保存最近200次执行记录。

真实AX调用仍未通过系统权限检测。CLI子进程权限归属与应用签名/位置需进一步定位，不能把模拟桥测试作为真实桌面通过证据。

## 模型与生命周期

bridge/harness.mjs 通过项目内官方 SDK 启动匹配版本运行时，使用独立配置目录与显式 API key。triage / draft 进程池各自串行排队。Flash负责判断/规划，Pro负责处理/交付。session/wait 超时180秒，超时关闭对应池；排队时间不包含在单次执行超时内。缺少可靠单任务取消和精确排队位置。

SSE重连成功清除过期断线气泡；前端静态资源需要重新加载才能更新。原生鼠标全局监听调用 window.shiyiDismiss，页面同时支持 Esc 与内部空白关闭。原生副本用登录钥匙串里的稳定身份「Shiyi Local Signing」签名（`SHIYI_SIGN_IDENTITY` 可改），重建后指定要求不变，已授予的屏幕录制和辅助功能不会因 cdhash 变化而失效。建不出证书时退回 ad hoc，并在日志里说明授权会在下次重建时失效。

## 本机接口

daemon 只听 127.0.0.1。首次启动在数据目录（默认 ~/.shiyi，或 SHIYI_HOME）写入 token，权限 0600，之后沿用。会改状态或返回私有内容的接口必须带请求头 `X-Shiyi-Token`：POST /observe、/focus、/action，以及 GET /events、/file。请求如果带了 Origin，必须是 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`；没有 Origin 的本机 CLI 和原生端，只要令牌对就放行。桌宠页面由 daemon 注入这份令牌，再用同一个请求头订阅事件和提交操作。daemon 把当前端口和令牌写进数据目录的 daemon.json（0600）。原生端每次连接都读这份文件，所以系统在授予屏幕录制后自行重启应用时，仍然能找到后台；没有这份文件时端口用 18746。环境变量 SHIYI_URL、SHIYI_TOKEN 只在文件还不存在时使用。响应不设置跨源放行头。

GET /debug/last 会返回原始 OCR。它默认不存在；只有 SHIYI_DEBUG=1 或 `--debug` 时才打开，并且同样要令牌和来源检查。

## 验证

`npm test` 覆盖模型配置、页面变化的本地过滤与判断限额、无 key 的演示模式、任务执行、本机接口鉴权，以及跨软件行为信号、剪贴板脱敏和三类安全执行。`node scripts/action-policy-test.mjs` 检查建议按钮策略。`node scripts/actions-test.mjs` 用隔离模拟桥做 8 项操作权限检查，不接触实际应用。这些都不需要 API key。GitHub Actions 在 push 和 pull request 上运行 `npm ci`、`npm test` 和 action-policy，并在 macOS 上按 `scripts/start-desktop.sh` 签名后执行 `codesign --verify --deep --strict`。

真实模型分别验证机会判断、单步规划、工具计算交叉验证和 reviewContext 文件读取；独立 npm 运行时的模型连接与工具交付已验证。完整原生权限、实际填写、外部点击关闭、定时投递桌宠仍待验证。

当前状态以本文件和 PRD 的验收边界为准。

## 独立安装与凭据（v0.3）

项目通过官方 SDK 与固定版本的 npm 运行时依赖启动 Agent，不依赖预安装桌面软件、绝对安装路径或已有登录态。用户 npm ci 后可以直接 npm start。未填写 MODEL_API_KEY 或 SHIYI_API_KEY 时进入演示模式，用中文剧本走通建议和任务；要真实模型再在 .env 填写 MODEL_API_KEY、MODEL_BASE_URL 和 MODEL_NAME，然后运行 npm run check:model 并重启。运行时使用独立 SHIYI_HOME/runtime，模型凭据由显式环境变量传入；模型型号与接口地址可配置，按 OpenAI 兼容方式调用，不必声明供应商。已有 SHIYI_*、MOONSHOT_API_KEY、DEEPSEEK_API_KEY 仍可读取。源码运行需要 macOS 原生构建环境、Node 24.9+ 和 npm。真实 API 验证需要用户提供 key；模拟测试不能替代该验证。

依赖审计修复：通过 overrides 将 undici、fflate、MCP client 和 Zod 的依赖解析到修复版本；锁文件审计为0项漏洞，真实模型连接与工具交付已回归通过。

模型 key、接口地址和模型名写在本地 .env，不进入 Git。真实调用仍需对应服务凭据验证。
