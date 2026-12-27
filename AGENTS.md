# AGENTS.md — wxwright AI Agent 接管指南 / Agent Takeover Guide

> 本文档面向任何接管本项目的 AI Agent（Claude Code / Codex / ZCode / OpenCode / 人类工程师）。
> 目标：读完本文档即可安全地继续开发，不重复踩坑。改完任何东西后，若发现新坑，**必须更新本文档第 7 节**。

---

## 1. 项目是什么 / What this is

wxwright 是**面向社交媒体创作的桌面客户端 + Rust 引擎**：一条 Markdown，多渠道分发。
核心理念（PRD §3.1 / §16）：**同一颗引擎，每个平台 = 一套「预览形态 + 合规规则表 + 导出物」**。

- 唯一信源：文章库里的 Markdown（frontmatter 含 title/theme/platform）。
- 渠道三件套（切换平台时整体切换）：
  - 预览形态：微信=方言长文滚动 / 小红书=笔记壳（图组+文案）/ 知乎=中性排版文章。
  - 规则表：微信 R-1~R-4（官方规范）；小红书 XHS-1..5；知乎宽松。
  - 导出物：微信=方言富文本复制/推草稿；小红书=纯文本文案+图组；知乎=Markdown。
- 当前平台注册表：**7 个**——微信公众号 / 小红书 / 知乎 / Facebook(Meta) / Instagram / X / LinkedIn
  （`wxwright-core/src/platform.rs`；`PlatformSpec` 含 `export_kind` 行为字段，描述符是数据不是行为）。
- 作者品牌：**AI瑶 · 公众号「码聋」· github.com/YaoIsAI**（不得改动/移除）。

## 2. 仓库结构 / Layout

```
crates/wxwright-core/    引擎：parser(IR) / render(方言) / normalizer / validator(R-规则) /
                         theme(TOML) / platform(平台注册表+出口适配) / img / clipboard / htmlutil
crates/wxwright-cli/     CLI：convert / validate / fix / copy / draft / publish / platforms / doctor / agent-card / mcp
crates/wxwright-mcp/     MCP stdio server（12 工具，手写 JSON-RPC，per-request catch_unwind）
crates/wxwright-mp/      公众号 API（凭据 keyring / 草稿 / freepublish / mmbiz 上传）
gui/src-tauri/           Tauri 2 桌面客户端后端（Rust；不是 crates/ 下的成员）
gui/src-tauri/src/       ai.rs(Provider/SSE/complete) · jobs.rs(统一 AI 生成运行时) · social.rs(海外平台 BYO 一键登录/凭据) · comfy.rs(ComfyUI) ·
                         updater.rs(在线更新：check/install + 进度事件) ·
                         articles.rs(文章库 frontmatter) · extract.rs(PDF/DOCX/HTML 文本提取) · commands.rs · lib.rs
gui/ui/                  index.html · app.js(主逻辑,~4100行) · ai-jobs.js(生成任务桥) · pet.js(宠物墨仔) ·
                         brand-logos.js(17厂商+5平台官方矢量,内嵌 path/dataURI) · styles.css · qrcode.jpg
DESIGN.md                UI 设计事实源（AI 可执行约束：三层 token、三栏 AppFrame、原语、禁字面色）
design/tokens.css        共享 token 唯一事实源；design/primitives.css 组件原语；
                         design/legacy-hex-baseline.txt 桌面端历史字面色冻结基线
services/wxwright-sync/  公众号第三方平台扫码授权同步服务（独立零依赖 Node>=18 服务，
                         WXBizMsgCrypt / 票据与令牌中控 / 正文图上传 / 草稿 / freepublish；
                         自带 mock 微信端到端测试，见其 README 与 SPEC）
tools/icongen/           图标生成（1024px 超采样→Lanczos3→8帧 ICO）
tools/make-latest-json.py
                         从 Release 产物合成 updater 清单 latest.json（含签名
                         key id 与 tauri.conf pubkey 的交叉校验）
tools/verify-macos-signature.py
                         离线校验 macOS Mach-O 内嵌签名（CodeDirectory 页哈希
                         全量比对，无需 Mac；发布前验 CLI 包 / dmg 内二进制）
dist/                    发布目录（两 exe；gitignore；**发版必须手动同步**）
PRD.md / CHANGELOG.md / AGENTS.md / docs/
```

## 3. 常用命令 / Commands

```bash
cargo test --workspace                       # 全量测试（当前 208 通过 + 7 条 live ignored，必须全绿才能交付）
cargo test -p wxwright-gui live_theme_generation_smoke -- --ignored --nocapture
                                             # 真实 API 冒烟：AI 生成主题端到端（花 token，需已配 Provider）
cargo build --release                        # 发布构建（~7 分钟）
cargo run -p wxwright-cli -- convert a.md --out a.html
cargo run -p wxwright-cli -- validate a.md --strict   # 退出码 0/1/2
cargo run -p wxwright-cli -- platforms       # 平台注册表（非 TTY 自动 JSON）
cargo run -p wxwright-cli -- convert a.md --platform xhs   # 非微信平台的制品；会一并报该平台文案规则，
                                             # 命中 block 级违规时退出码 1
cargo run -p wxwright-cli -- doctor --strict # CI/SCP 前置门禁（有问题退出码 1）
cargo run --release -p icongen               # 重生成图标
python -m http.server 8742 -d gui/ui         # 浏览器 demo 模式（无后端）验收 UI
python tools/gui_demo_e2e.py                 # 桌面前端 10 项 Playwright 验收（可见 Chrome）
cd services/wxwright-sync && node test/run-tests.js   # 同步服务 26 条 mock 微信断言（零依赖）
python services/wxwright-sync/test/ui_e2e.py # 同步工作台 20 项浏览器验收（真实服务+真实 CLI）
```

**交付流程**：`CARGO_TARGET_DIR=E:/wxwright-build cargo build --release` → `taskkill //IM wxwright-gui.exe //F; sleep 2` →
`cp E:/wxwright-build/release/*.exe dist/`（**没有 /target 段**；C 盘 target 里是 0.10.0 时代旧 exe，见坑 33）→ 重启 `dist/wxwright-gui.exe` → git commit。
**用户启动的就是 `dist\wxwright-gui.exe`**，忘记同步 dist = 用户看不到任何修复。桌面端验收前端时，用
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333"` 启动 + CDP `Runtime.evaluate` 查 `script[src*=app.js]` 的 ?v= 版本，确认资产真的进 exe。

## 4. 架构铁律 / Hard invariants（违反即事故）

1. **Tauri 命令阻塞主线程 = 卡死**。一切阻塞 IO/网络必须 `async fn` + `spawn_blocking`。
2. **命令在 commands.rs 定义后必须注册进 lib.rs 的 generate_handler**，否则是死代码
   （线索：模块内函数报 never-used 警告）。**已由 `tests/gui_governance_test.rs` 自动守卫**：
   它 diff「带 `#[tauri::command]` 的函数」与「`generate_handler!` 里的清单」，双向断言。
   临时把某条注册摘掉会让测试红（已做反证检验）。
3. **no_emoji 测试**（`crates/wxwright-core/tests/no_emoji_test.rs`，PRD 3.8-B）：产品文件
   （代码/HTML/CSS/JS/AGENTS.md 等所有入库文本）禁止一切 emoji，连勾选框符号
   U+2611/U+2610 都拦（本文件第 7 节就是被它抓出来的）。文案用文字或内联 SVG。
4. **`t()` 缺 key 必须返回 key 名**，绝不显示 undefined；新 UI 字符串必须同时补 zh+en 两个字典
   （gui/ui/app.js 的 I18N），静态 HTML 用 `data-i18n` / `data-i18n-placeholder` /
   `data-i18n-title` / `data-desc-i18n`（applyI18n 统一处理）。
   **已由 `tests/gui_governance_test.rs` 自动守卫**：比对两个字典的 key 集合是否一致，
   并检查 index.html 里每个 `data-i18n*` 引用的 key 在两个字典里都存在。
   注意 I18N 的值可能是箭头函数 + 模板字符串（`key: (id) => \`...\``），守卫测试用
   「先剥离字符串字面量再扫 `ident:`」的方式解析，不会把值里的冒号误当 key。
5. **前端子资源有 cache-bust**：index.html 引用 `?v=N`。**每次改前端文件必须递增该文件的 v**
   （styles.css / app.js / ai-jobs.js / pet.js / brand-logos.js 各自独立）。
6. **密钥隔离**：明文 key 文件已于 2026-12-15 移出仓库根目录到 `%APPDATA%/wxwright/agnes-ai.txt`，禁止再放回仓库；`dist/`、`settings.json` 被 .gitignore 排除；
   API Key 只进系统钥匙串（keyring，失败回退 %APPDATA%，仓库外）。任何密钥不得入库/入文档/入日志。
7. **官方 logo 库**（brand-logos.js）：Simple Icons CC0 抓取（404 响应体会被写成假 svg，
   必须 grep `<path` 验证）；Simple Icons 没有的（xAI/Zhipu/LinkedIn）取 Wikimedia 官方素材
   并在 CHANGELOG 注明来源。不要手绘品牌标。
8. **SVG 组件插入必须作为文档末尾独立块**（光标插入会嵌进列表/代码块导致渲染失效）。
9. **MCP 工具面**（12 工具）由 `tool_surface_matches_agent_card` 漂移测试锁定：
   改工具清单必须同步 agent card + README，否则 CI 红。
10. **修改 logo/图标**需三处同步：master.svg、index.html symbol、icongen 重跑。
    icongen 一次产出全部平台产物：Windows/Linux 满幅 PNG+ICO，**macOS 官方规格
    icns（824/1024 squircle 超椭圆 + 柔和投影）自动合成**——`gui/src-tauri/icons/`
    下的文件是生成物，**禁止手改、禁止用 `tauri icon` 重生成**（会退化成满幅 icns
    并丢掉 8 帧 ICO）；流程与验证命令见 `docs/icon-sop.md`。
11. **主题角色以 `wxwright-core/src/roles.rs` 为唯一事实源**。渲染器、AI 主题提示词
    （`ai::theme_schema()`）与 `validate_generated_theme` 三方都从 `ROLES` 取。
    **新增/改名的 role 必须三处同时成立**，`tests/theme_roles_test.rs` 会给每个 key
    写入一条独特声明并断言它出现在渲染结果里——「提示词教一套、渲染器认另一套」
    会直接测试失败（这条铁律来自 card_* 角色被静默丢弃的事故）。
12. **剪贴板/草稿的图片门禁只有一处实现**：`ImageOutcome::paste_hostile()`。
    共有**五个写出口**必须全部用它：CLI copy（`main.rs`）、MCP copy、MCP draft_create、
    GUI copy、GUI 推草稿。`tests/image_gate_test.rs` 会扫描源码，
    任何手写的 `inlined && !mmbiz` / `starts_with("data:")` 判断都会让测试红。

13. **```html 围栏是 AI 的富样式通道，白名单是唯一的安全模型**：
    `htmlutil::html_block_allowed` / `markup_allowed`（allowlist，不是 blocklist——黑名单只防住作者想得到的那几种）。
    放行的标签表就是方言词汇表；**`img` 和 `a` 被有意排除**（前者绕过素材门禁、后者 MP 不保留链接）。
    通过白名单的 HTML 原样进渲染输出（**三种入口同一判定**：```html 围栏、裸块级 HTML、行内片段——模型实测永远写裸 HTML，提示词教不会，引擎必须兜住），再由管线统一 normalize；不通过的转义/降级代码块。
    **SvgEmbed 准入同用此扫描器 + SVG_EMBED_TAGS 词表**（旧版是 10 条黑名单，`onmouseover` 漏过，勿回退）。
    AI 主题/组件提示词若要教模型用 HTML，教的就是这张表。
## 5. 统一 AI 生成运行时 / jobs.rs（新功能一律走这里）

- 任何 AI 生成 = 一个 job：`ai_job_start(kind, params)` → 事件 `ai-job {id,kind,ev,data}`
  （ev = status|delta|think|done|error）→ `ai_job_stop(id)` 协作取消（SSE 读循环断连 / ComfyUI /interrupt）。
- kind：`theme` | `svg` | `poster` | `image` | `comfy`。chat 任务共用规格表
  （system prompt → extract → validate → 回喂修复，预算阶梯封顶 16384）。
- **前端交互规范（用户明确要求）**：触发按钮自身变「停止」（ai-jobs.js 的按钮态模式，
  capture 阶段拦截第二次点击）。**禁止**新增控制台框/思考框/独立停止按钮。
- 推理模型（o1/o3/r1/reasoner/glm-z/qwq…）自动放大起始预算；空正文+length 截断自动加倍重试。

## 6. 验证流程 / Verification（用户对"声称修了但没修"零容忍）

1. 代码级：`cargo test --workspace` 全绿 + `node --check` 每个 JS。
2. 浏览器级：`python -m http.server 8742 -d gui/ui` + 截图验收布局/交互
   （注意：demo 模式无 Tauri 后端，AI/附件/绑定等会提示"演示模式不可用"，属预期）。
3. 桌面级：release 构建 → 同步 dist → 重启 → 用户实际点击路径走查。
4. **每个修复必须给用户证据**（截图/DOM 查询结果/测试输出），不接受"应该好了"。

## 7. 踩坑清单 / Pitfalls（历史事故，勿重蹈）

| # | 坑 | 后果 | 正确做法 |
|---|---|---|---|
| 1 | **bash heredoc 写 python 补丁**：`\\n` 折叠、引号截断 | 补丁静默失败/半途 abort | 多行补丁一律 Write 工具写 .py 再执行，每个 replace assert |
| 2 | **补丁把新函数插文件顶部、旧定义残留** | JS 后定义覆盖前者，新功能是死代码（addAttachment 事故：多格式附件半年不生效） | 补丁必须先定位并删除/替换旧定义；交付前 `grep "^function X" \| sort \| uniq -d` 扫重复 |
| 3 | **init 重写裁掉尾部函数** | 死引用（renderComfyStatus 等四函数事故、logo 彩蛋丢失） | 重写大段代码后用 declared vs referenced 差集扫描 |
| 4 | **命令漏注册 lib.rs** | 整条链路死代码（extract_document_text 事故） | 见铁律 2 |
| 5 | **忘记同步 dist/** | 用户看不到修复 | 见交付流程 |
| 6 | **前端缓存** | 改动不生效 | cache-bust 递增（铁律 5） |
| 7 | **伪造成功** | 用户信任崩塌 | 未验证 = 未完成；证据先行 |
| 8 | **浏览器 demo ≠ 桌面端** | demo 里 AI 全部"不可用"被当成 bug | 向用户说明边界；桌面功能走桌面验收 |
| 9 | **Tauri 同步命令** | 全 UI 卡死 | 见铁律 1 |
| 10 | **Simple Icons 404 假 svg** | logo 缺失 | grep `<path` 验证；缺失走 Wikimedia |
| 11 | **CSS 自造变量名** | 样式静默失效 | 用真实变量：--accent/--accent-soft/--bg-subtle/--text-secondary/--border/--err/--ok |
| 12 | **[hidden] 被 display:flex 覆盖** | 面板关不掉 | 全局 `[hidden]{display:none!important}` 必须保留 |
| 13 | **iframe sandbox 空** | 父页 evaluate 拿不到 contentDocument（安全特性） | 验证预览内容用 CLI convert --json 或 srcdoc 前的模型数据 |
| 14 | **demo 流式被后台 tab 节流** | 浏览器验收卡顿 | demoStream 已 chunk 化（24字/90ms），finalizeAiMessage 有 isConnected 守卫 |
| 15 | **raw 字符串 `"#` 提前终止** | Rust 编译错 | 用 `r##"..."##` |
| 16 | **API Key 入库** | 事故级 | 见铁律 6；每次 commit 前 `git check-ignore` 复查 |
| 17 | **用户会亲手改代码/文档** | 接管时假设过期 | 接管先 grep 版本号/关键字核对落盘，别信上次记忆 |
| 18 | **宠物形态切换** | 用户否决了交叉淡入（生硬） | 保持直接切换 `im.src = ...`，不要自作主张加过渡 |
| 19 | **AI 交互新增控件框** | 用户否决（要求极简） | 一律按钮态复用（生成中→停止），见第 5 节 |
| 20 | **native `<select>` 无法放 logo** | 平台下拉需求不达标 | 自定义 trigger+menu（参照 #platform-trigger / #ai-model-menu 模式） |
| 21 | **手机样机自带假状态栏** | 壳内再画 9:41 会双重叠加 | `.device-status` 透明覆盖 iframe 顶部（iOS 54px）；壳只留 34px 空白带（shellTop） |
| 22 | **demo 分支提前 return** | 渠道壳改动在 8742 浏览器里完全不可见，误判"没实现" | 非 invoke 分支同样接渠道壳（demoCaptionFromMd / demoPlainHtmlFromMd） |
| 23 | **新增平台只改 core** | demo 回退/菜单 logo/壳调度缺一处就半联动 | 加平台五处同步：core PlatformSpec → demo 回退 PLATFORMS → PLATFORM_LOGOS → SHELL_BUILDERS → 预设 |
| 24 | **Windows 下 `cargo test` 跑不了 mock_app 测试** | 测试二进制启动即 `STATUS_ENTRYPOINT_NOT_FOUND`（tauri#11028，DLL 入口点）；PATH 注入 WebView2Loader.dll 也无效 | 命令层测试走不需要 AppHandle 的纯函数/同步入口（如 `generate_theme`），并加 `#[ignore]` live 冒烟真实验证；jobs.rs 的 emit/chat_stream/run_chat_task 已改成 `R: tauri::Runtime` 泛型备用 |
| 25 | **HTML 重复 id 二次发生（comfy-launch-path / svgkit-desc）** | getElementById 只认第一个，后出现的输入框/span 成静默死控件 | 加弹窗输入框先 `grep -o 'id="[^"]*"' index.html \| sort \| uniq -d` 扫重；两个弹窗需要同字段时一个改名 + 双向同步 |
| 26 | **demo 存根 UI 没绑事件** | 素材存根卡的插入/工坊/删除按钮点击静默无反应，验收时被当 bug 报 | demo 回退的每个按钮要么绑真实 demo 行为、要么统一回 demo_mode toast，不留死按钮 |
| 27 | **CI 工具链钉在 1.96（dtolnay/rust-toolchain@1.96）而本地已可 rustup update** | 新 clippy（如 1.98）会引入新 lint，CI 与本地版本漂移导致「本地绿 CI 红」 | 升级步骤：本地 rustup update 后跑 `cargo clippy --workspace --all-targets -- -D warnings` 清零，再把两个 workflow 的 @1.96 升到新版本。1.98 已知待修：clippy::question_mark（theme 百分比解析 else-return）、clippy::unneeded_wildcard_pattern |
| 28 | **C 盘被 target 吃满（os error 112）两次复发** | cargo build/test 中途磁盘写失败，构建报 icongen/rustc exit 101 等莫名错误 | 报错先 `df -h /c` 查盘；`rm -rf target/debug/incremental`（3-11G）或整个 target/debug 速救；大型构建前预留 >10G |
| 29 | **`cargo run ... > file` 且构建失败时把目标文件写空** | 生成物（如 `gui/ui/demo-agent-card.md`）被截断成 0 字节，且 stderr 被 `2>/dev/null` 吞掉，看上去像「命令成功但没输出」 | 先输出到临时文件并判空再覆盖：`cargo run ... > /tmp/x 2>/tmp/x.err; [ -s /tmp/x ] && cp /tmp/x dest || cat /tmp/x.err` |
| 30 | **C 盘满到 `rm -rf` 之后可用空间反而更少** | 其他进程（系统更新/索引/备份）在同时吃盘，跟 C 盘抢空间没有胜算 | 直接换盘：`CARGO_TARGET_DIR=E:/wxwright-build cargo build --release`（E 盘 134G 可用），零风险且不影响 dist 同步 |
| 31 | **主题 role 声明了但渲染器不读** | AI 生成主题「合规却无效」，用户感知为「AI 排版没用」（card_* 事故：`let _ = row;` 式的 `let _ = role;`） | 见铁律 11；`roles.rs` + `theme_roles_test.rs` 双重锁定 |
| 32 | **卡片容器在标题后闭合，正文被 append 成兄弟节点**（render_card 事故） | 所有 callout（[!WARNING]/[!IMPORTANT]/[!TIP]/[!NOTE]）底色只盖住标签行，正文落白底，卡片视觉=细条；用户感知为「卡片效果没有」 | 正文块必须渲染在容器 section 内部；验证卡片要看「正文是否在色底上」，不能只 grep 背景色出现与否 |
| 33 | **dist 同步从 `C:/…/target/release` 拷贝**（CARGO_TARGET_DIR=E: 后 C 盘 target 是 0.10.0 时代旧 exe） | 新构建其实成功，但拷进 dist 的是旧 exe：Rust 修复丢失 + 前端嵌 v24——busy spinner（v26）、侧栏轮询（v27）连续两次「已交付」实际全没生效；测试还误判成「前端代码没跑」 | 一律 `cp E:/wxwright-build/release/*.exe dist/`（CARGO_TARGET_DIR 本身就是 target，**产物在 release/ 下，没有 /target 段**）；桌面端验收先 CDP 确认 `app.js?v=N` 是新版本 |
| 34 | **原子代际判定写成「fetch_add 的返回值 vs load 的新值」**（AI 停止按钮事故：`chat()` 用旧值作 my_gen，`stop()` 存新值，判定式恒不成立；停止从未生效，且残留 STOP_GEN 让下一次对话首行即中断） | 用户点停止无反应，或「刚发就停」；有提交标题声称修了但没碰判定式 | 代际算术抽成 `next_generation(&AtomicU64)` / `mark_stop_for_current()` 纯函数，用局部原子做**双向**单测（停止必须命中当前、空闲停止不得污染下一次）；交付前把 bug 放回去确认测试会红 |
| 35 | **契约测试只做前向断言**（`theme_roles_test` 只验「声明了的都被消费」，抓不到「渲染器支持但表里没声明」→ h6 漏网，`validate_generated_theme` 会拒绝一个合法 key） | 主题校验器拒绝一个实际生效的 role；同类问题在「动态拼 role」处（`format!("h{}", level)`）最容易发生 | 契约必须**双向**：前向用探针断言每个 key 生效；反向用端到端驱动枚举动态角色族（h1..=6）并断言「既生效又已声明」；再加算术自检测试锁住角色/key 数量 |
| 36 | **列表上限截断不区分严重度**（`MAX_VIOLATIONS=500` 一视同仁丢弃 → 501 条 warn + 1 条 `<script>` 被判 compliant，退出码 0） | 「有阻断违规」被静默变成「没问题」，零失真承诺失效；MCP 的 validate 同样中招 | 阻断级给独立上限（`MAX_BLOCK_VIOLATIONS`），warn 可以被截断，**block 永不被隐藏**；回归测试构造「超额 warn + 1 个 block」断言 block 仍在 |
| 37 | **同一判定在多条路径上各写一遍**（图片门禁 `inlined && !mmbiz` 曾在 CLI/GUI/MCP 各写一份，MCP 那份还漏 http 与读取失败；`wxwright_draft_create` 干脆一道门禁都没有） | 同一篇文章，四条路径给出四个不同答案 | 判定只留一处实现（`ImageOutcome::paste_hostile()`），全部写出口调用它；再加**源码扫描测试**（`tests/image_gate_test.rs`）让手写过滤无法复现 |
| 38 | **`ureq` 不读环境变量也不读 Windows 系统代理**（本机 Clash 在 127.0.0.1:7897，`curl` 走 `HTTPS_PROXY` 能通，应用内直连 Cloudflare 前置的境外端点全部 `os error 10060`） | 桌面端 AI 助手 / 云端生图 / X·LinkedIn 换 token **全部不可用**，但日志只显示「连接超时」，极易误判成「服务商挂了」或「密钥错了」 | 境外出口一律走 `gui/src-tauri/src/net.rs` 的 `with_env_proxy`（读 `HTTPS_PROXY`/`ALL_PROXY`/`HTTP_PROXY` + `NO_PROXY=*` 退出）。**本地（ComfyUI 127.0.0.1）与境内（微信 API）保持直连**——别开 ureq 的 `proxy-from-env` feature，它没有 NO_PROXY 支持且 `ALL_PROXY` 优先于 `HTTPS_PROXY`，会把回环请求也塞进代理 |
| 39 | **`cargo test ... \| grep "test result"` 会把编译失败伪装成「没有测试」**（本次实测：E 盘增量目录被瞬时占用 → `os error 5 拒绝访问` → 编译中止 → grep 无输出 → 汇总统计显示为空，差点被当成通过） | 静默漏测；比报错更危险 | 跑测试时**先看退出码**，或用 `set -o pipefail`；拿汇总数时断言它非空（`[ -n "$TOTAL" ] \|\| exit 1`）。Windows 上若出现 `os error 5` 占用增量目录，加 `CARGO_INCREMENTAL=0` 重跑即可（多为 Defender 扫描新写的 .rmeta） |
| 40 | **CI 卡死与 CI 慢是两种病**（spec-gate 的 npm install 内 puppeteer Chromium 下载挂死 24 分钟零输出，三次绿代码被 15 分钟上限取消；调大 timeout 无效） | 绿代码反复假红；缓存永不命中（job 不成功→缓存永不保存） | **先拉 job 日志（`gh api .../actions/jobs/<id>/logs`）区分 hang 与 slow**：hang 用「单步 `timeout 360` + 重试循环」治，slow 才调大 timeout；配 actions/cache 让首次成功后秒装 |
| 41 | **模型不包围栏，提示词教不会**（chart JSON 裸写段落、JSON 黏在前言句尾、表格后紧跟 spec 行被 CommonMark 懒延续吸进表格 cell——三形态实证，铁律+示例提示词均无效） | 读者看到源码/JSON 而非图表卡片 | **引擎必须兜住**：解析前隔离 chart JSON 行（isolate_chart_lines）+ 段内花括号平衡提取（extract_chart_json）+ 前导文字保留；html 通道同理（裸块/行内过白名单即渲染） |
| 42 | **CDP `Runtime.evaluate` 的 `exceptionDetails` 在 result 里层**（读错层级把 SyntaxError 吞成 None，表现为「表达式无声失败」）；且 `invoke` 是 async——**必须 `awaitPromise: true`**，否则拿到空 Promise 序列化成 {} | 误判「列表为空」「补丁没生效」，浪费排查轮次 | 封装 js() 助手时在 `r["result"]["exceptionDetails"]` 读异常；长字符串一律 `json.dumps` 注入，不走多层转义 |
| 43 | **点侧栏条目会自动保存脏缓冲进该文章**（违规演示残留在编辑器时点库条目=把演示内容覆盖进手册文件） | 用户文章被测试内容覆盖；推草稿推错内容 | **切换文章/推草稿前必须校验编辑器内容**（含关键正文/图数门槛，不符即中止）；恢复靠上下文原文重写 |
| 44 | **`cargo test` 不重编 CLI bin**（库测试绿 ≠ 二进制新——两次被陈进制 debug CLI 误导行为验证） | 用旧 exe 验证新行为，结论相反 | 行为验证前先 `cargo build -p wxwright-cli`；验证一律用刚构建出的产物路径 |
| 45 | **WebView2 的 CDP `Page.captureScreenshot` 返回空**（0 字节，plain/beyondViewport 均如此） | 截图管线看似成功实则全空文件 | 桌面截图走 PS 窗口捕获（GetWindowRect+CopyFromScreen，1396×919）；网页截图走 Playwright 元素截图 |
| 46 | **追加/heredoc 代码后必须重跑 `cargo fmt --all -- --check`**（追加 builtin-variants 测试后没跑，fmt --check 三平台齐红一次） | CI 假红一轮 | fmt 在追加**前**跑不算数；任何写文件操作后 gate 前必须再 fmt --check |
| 47 | **Edit 加了调用但后续 Edit 的 old_string 含该行会把调用删回去**（变体兜底 ensure_default_variants 加了又被还原成死代码，实测主题未被补才暴露） | 函数成死代码，功能静默失效 | 每次功能性 Edit 后 **grep 调用点确认真在链路上**；新功能用 live 实测闭环而非仅单测 |
| 48 | **GitHub Actions step 级 `env:` 不参与同一 step 的 `if:` 判定**（休眠签名 step 用 `if: env.SIGNING_PFX != ''` + step 级 env，条件恒 false，配了 secret 也静默跳过；叠加 working-directory 指错导致永远找不到安装包——「infrastructure-in-waiting」双缺陷叠加，真到启用那天才会爆） | 配置了 secrets 的发布仍然不带签名，且无任何报错 | 条件里要用的 env 必须放在 **job 级**（workflow 级更宽但会泄漏给全部 step），step 级 env 只供 `run:` 消费；带 working-directory 的查找一律先核对目标路径的基准目录 |
| 49 | **tauri-bundler 在无 `APPLE_SIGNING_IDENTITY`/`APPLE_CERTIFICATE` 时完全跳过 codesign**（app.rs 是 `else if let Some(keychain)`，不是 ad-hoc 兜底），产物只有链接器在裸二进制上的 ad-hoc blob，bundle 无密封（dmg 里没有 `_CodeSignature/CodeResources`） | Apple Silicon 上被隔离下载的 app 被 Gatekeeper 判「已损坏，无法打开」，无任何绕过按钮；「右键→打开」指引对这种弹窗从来无效（Sequoia 起右键绕过本身也被移除） | macOS 发布 job 必须设 `APPLE_SIGNING_IDENTITY`（无证书用 `-` = ad-hoc，bundler 会 inside-out 密封 bundle）；CI 加 `codesign --verify --deep --strict` + CodeResources 存在性门禁；给用户的指引只能是 `xattr -cr` 或系统设置「仍要打开」。注意空 secret 以空字符串形态进 step env，bundler 的 `var_os()` 把它当已配置——构建前必须 unset（见 release.yml）。验证签名状态可离线做：解 dmg（koly→plist blkx→zlib→HFS+）→ 解析 Mach-O 的 LC_CODE_SIGNATURE → CodeDirectory 页哈希逐一比对 |
| 50 | **产物收集步骤 glob 手误多写一层（`target/*/*/release/bundle`，实际是 `target/<triple>/release/bundle`）且 `[ -d ] \|\| continue` 把「一个目录都没匹配到」静默吞掉**（v0.11.2 首发实测：x64.dmg 已产出并密封在 runner 上，收集 0 个文件，upload-artifact 只发 warning，job 全绿，Release 缺一个资产） | 构建成功但产物丢失，Release 残缺，而 CI 没有任何红 | 收集/拷贝类步骤**末尾必须断言非空**（`ls dist-artifacts \| grep -q . \|\| exit 1`，见 release.yml），并 `ls -l` 留证据；嵌套 glob 落笔前对照真实输出路径逐段核对；upload-artifact 的「No files were found」只是 warning，不能当失败信号 |
| 51 | **styles.css 里 svgkit 样式块整段重复出现两次**（历史追加事故，两段逐字相同；后者静默覆盖前者，改前不改后=改了白改） | 样式「改了没生效」或删除后残留一半，排查时间翻倍 | 大段 CSS 追加前先 `grep -c '段首注释\|特征类名'` 查重；删除功能时对类名做全文件 grep 而不是凭记忆只删一处；本次 v0.12.0 侧边栏化时清理 |
| 52 | **测试隔离只覆盖了本平台的环境变量**（多账号配置测试只重定向了 Windows 的 `APPDATA`，而 `util::config_root()` 在 Linux/macOS 读 `XDG_CONFIG_HOME`/`HOME`——CI 上解析到真实 home 的 `.config/wxwright`，目录不存在 → `NotFound`，本地 Windows 绿、CI 双平台红） | 本地全绿的 PR 在 CI 双平台红一轮 | 重定向「配置根目录」类测试前，先看 `config_root()` 的**全部分支输入**（Windows=APPDATA；Unix=XDG_CONFIG_HOME 优先、HOME 兜底），三个都指向同一个临时目录并在 Drop 里恢复；临时目录必须 `create_dir_all(dir.join("wxwright"))` 预建子目录。**同一个坑 2026-11-03 在 `cli_behavior.rs` 复发**：主题夹具只往 `appdata/wxwright/themes` 复制，Windows 绿、macOS+Ubuntu 同一条测试退 2——夹具凡是喂 `config_root()` 派生路径的，一律**两种布局都写**（`appdata/...` 与 `config/...` 循环复制），别猜当前平台走哪支。 |
| 53 | **工作流用 GITHUB_TOKEN 推的 tag 不会触发其他工作流**（「打 tag → 触发 Release」的 dispatch 壳跑成功了、tag 也推上去了，但 Release 流水线**静默没启动**——GitHub 明文规定 GITHUB_TOKEN 产生的事件不再触发 workflow run，防递归；job 全绿、tag 在远端，发布却没发生） | 发布「成功」了但什么都没发；只有回头看 `gh run list --workflow=release.yml` 才发现没新 run | **任何需要级联触发工作流的事件，都不能由 GITHUB_TOKEN 制造**。正解是把 dispatch 触发做进目标工作流本体（release.yml 自带 `workflow_dispatch` + `guard-version` 岗哨核对 Cargo.toml + softprops 显式 `tag_name: ${{ env.RELEASE_TAG }}`，单工作流双触发）；临时解锁可用**本地凭据**删掉远端 tag 重推。排查看 `gh run list --workflow=release.yml` 而不是 dispatch 壳的绿勾 |
| 54 | **macOS 图标用了 Windows 满幅方图**（icns 直接装满幅位图：1024 画布顶到四边。苹果官方规范是 1024 画布中央 824px 连续曲率 squircle（超椭圆 n=5）+ 透明边距 + 柔和投影；Dock/Finder 按位图原样渲染，满幅=比所有标准图标大一圈。v0.12.1 用户在 MacBook Air 实机发现） | 视觉不专业，与系统图标同屏突兀；此前每个 dmg 版本都带着这个问题 | icongen 自动合成 macOS 版（squircle 遮罩 + 824 网格 + 模板投影 → icon.icns），从管线根上杜绝；唯一入口 `cargo run --release -p icongen`，icons/ 产物禁止手改（`tauri icon` 会用满幅源覆盖 icns）。规范对照表、验证命令、发版后 dmg 复验见 `docs/icon-sop.md` |
| 55 | **更新器「签名私钥」与客户端内置「公钥」不是一对**（发布端换了钥匙、或 secrets 填成另一把 key；客户端只认编译期的 `plugins.updater.pubkey`，验签失败会拒绝安装且用户只看到一句「签名校验失败」） | 全量用户无法自动更新，只能手动重装；每一次发布都「成功」但没人能升级 | 发布脚本 `tools/make-latest-json.py` 解出签名里的 minisign key id 与 `tauri.conf.json` 公钥比对，不一致直接让 job 红；密钥轮换必须走 `docs/auto-update.md` 的两步流程（过渡版用旧私钥签名 + 新公钥内置，用 `vars.UPDATER_PUBKEY` 放行校验） |
| 56 | **想当然打开 `requireSignedVersion`**（它要求签名 trusted comment 里带版本号，而 tauri-cli 2.11.4 只写 `timestamp` 与 `file`；开启后所有更新都会被拒） | 更新通道全灭，且错误看起来像「签名坏了」 | 保持 `false`；等 CI 的 tauri-cli 升级到会写入版本的版本后再评估。代价（可被降级到旧的已签名版本）记录在 `docs/auto-update.md` 第 8 节 |
| 57 | **更新清单/资产静默缺失**（`latest.json` 没挂上 Release、某个平台缺 `.sig`、macOS 两个架构的 `wxwright.app.tar.gz` 同名覆盖） | 客户端永远显示「已是最新」，或只有部分平台能升级，而流水线全绿 | 构建产物收集必须包含 `*.sig`；`latest.json` 由脚本做全平台完整性与 key id 校验；macOS 归档在签名后按架构改名；发布后用 `gh api` 断言 `latest.json` 真在资产列表里（release.yml 已内置） |
| 58 | **渠道壳按固定 34px 预留状态栏，与样机真实状态栏高度不一致**（iOS 壳 `.device-status` 是 54px 覆盖层，`shellTop()` 只留 34px：时钟/信号一半在白底导航、一半压在红色封面上；Android 34px 恰好对所以一直没暴露） | 用户一眼看出样机「顶部状态栏坏了」，所有平台壳都中招 | 状态栏留白必须由设备类型推导（`statusBarInset()`：iOS 54 / Android 34，`homeBarInset()` 同理），禁止硬编码；切换设备要重渲染当前渠道壳，否则留白不更新 |
| 59 | **Gitee 首页直接复用 GitHub 版 README**（徽章、下载、克隆、作者链接全指向 GitHub） | Gitee 用户被导流到可能访问不了的站点，站点信息不一致 | 维护 `README_GITEE.md`（Gitee 徽章/发行版/克隆/作者，禁止 GitHub 链接），Gitee「默认页面」指向它；`docs/gitee-sync-sop.md` 规定两套说明与两套推送标准，代码树保持同一 commit |
| 58 | **清单只写带安装器后缀的键**（NSIS 安装版查 `windows-x86_64-nsis`，便携 exe 的 bundle_type 为空、只查 `windows-x86_64`；本地联调时最容易漏） | 便携用户收不到更新，联调时误判成 feed/网络故障 | `make-latest-json.py` 同时写 `windows-x86_64` 与 `-nsis`（以及 AppImage/deb 变体）；自建本地 feed 时手动补基键，做法见 `docs/auto-update.md` 6.1 |
| 59 | **以为 bundler 会给 deb 签名**（`tauri-bundler` 的 `debian.rs` 没有 `sign_updaters` 调用，只有 NSIS/MSI/AppImage/macOS 产物生成 `.sig`） | 清单脚本因「deb 有文件但无签名」直接失败，Linux 发版必红；若放宽则 deb 用户永远收不到更新 | release.yml 在构建后用 `cargo tauri signer sign` 以同一把 key 补签 `*.deb.sig`，再由清单脚本正常收录 `linux-x86_64-deb` |
| 60 | **先用 bundler 生成 updater `.sig`、再对同一个 exe 做 Authenticode 签名**（signtool 重写 PE，字节一变 minisign 必然对不上） | 启用 PFX 的那天，所有 Windows 客户端下载后验签失败，无法自动更新，而发布全绿 | 任何改动安装包字节的签名都必须发生在最后，并在之后重跑 `cargo tauri signer sign` 重建 `.sig` 再合成清单（release.yml 的 PFX step 已内置重签；本机签名流程见 `docs/code-signing.md`） |
| 61 | **发布流水线的守卫 job 只在 dispatch 运行**（`guard-version` 带 `if: github.event_name == 'workflow_dispatch'`；tag push 时它 skipped，而 GitHub 对 `needs` 的默认规则是上游 skipped → 下游全部 skipped） | tag 已在远端，workflow 1 秒内显示 completed/skipped，Release 根本没有创建；此前发布都靠手动 dispatch，问题被完全掩盖 | 守卫必须对所有触发运行，tag push 时同样校验 tag 名与 Cargo.toml；打完 tag 后先看 `gh run list --workflow release.yml` 不是 skipped，再逐 job 核对 |
| 62 | **原始 JSON 接口把微信错误当数据返回**（`draft_list` / `draft_get` / `freepublish_submit` 走 `post_with_token_value`，只做 token 刷新不做 errcode 判定；40164 白名单错误原样返回，GUI `v.item \|\| []` 读成空草稿箱） | 用户看到「草稿箱是空的」而不是「IP 不在白名单」；推送/群发同类失败也无提示 | 所有拿原始 body 的调用必须过 `ensure_ok`：errcode 非 0 一律转成带 code+errmsg 的错误；回归测试 `raw_json_errors_are_not_silent_success` 锁定 |
| 63 | **续写的上下文只取正文前 12k 字**（长文续写时模型看不到结尾，接不上最后一段，或从开头重写；同时旧版「插入光标」会把续写塞到顶部/未闭合围栏里） | 续写结果重复、断裂，或把正文写进代码块 | 续写上下文取「开头 2k + 结尾 10k」；追加前断言文章与回复的 ``` 围栏均为偶数；整篇润色/适配只能「替换正文」，不提供光标插入 |
| 64 | **AI 撤销快照跨文章/跨手工编辑存活**（`lastFixUndo` / `lastAiAppend` 只在下一次 AI 操作时被覆盖；切换文章、切平台、手动输入后仍能点「撤销」，把另一篇文章或更早的正文写回编辑器；快照也没记 dirty，撤销后「未保存」状态错乱） | 撤销一次 AI 修复会静默覆盖用户此后写的内容，甚至把别的文章注入当前文章；一旦保存就落盘 | 快照只属于「某篇文章 + 某个平台 + 某次编辑」：手动输入、切换/新建文章、切平台、插入/替换/追加都必须立即置空；快照记录并恢复 dirty；打开 HTML 文章时渠道强制回 wechat，未知 platform id 不切换；**保存（persistCurrent）也立即置空**——内容已落盘，撤销等于把修复前的正文写回并重新弄脏 |
| 65 | **CLI 先打印报告、再写 `--out` 制品**（v0.18.0 的 convert：`--out missingdir/a.html` 先输出 `ok:true`，再补一个 `{ok:false,error}` 文档；`fix --out -` 还把制品写成一个名为 `-` 的文件） | Agent 读到第一份文档就以为文件已生成，整套自动化基于不存在产物继续跑；`ok` 还硬编码 true，阻断违规也 exit 0 | 制品一律 **write-then-report**（`write_artifact` / `announce_artifact`，main.rs）：写失败=拒绝（exit 2），只输出一份错误文档、不留半成品；`ok` 必须由 `blocking_count` 推导；`cli_behavior.rs` 断言 stdout 恰好一份文档且没有 `-` 文件 |
| 66 | **`copy --dry-run` 也会真的上传素材**（dry-run 仍按凭据构建 Upload transport，图片进永久素材库，然后报「剪贴板干净」） | 「先看会不会失败」的命令改动了公众号账号；用户以为 dry-run 无副作用 | dry-run 强制 `ImageMode::Keep`（零网络），图片门禁改用 `ImageOutcome::dry_run_hostile(uploads_enabled)` **预测**而非跳过；`uploads_skipped:true` 写进 JSON；`image_gate_test` + `cli_behavior` 锁死 |
| 67 | **frontmatter 只认 `\n`，CRLF 文件整块被当正文**（Windows 编辑器存的 `.md`：title/theme/platform 全部失效， yet 命令照常成功） | 平台/主题/标题静默不生效，产物回到默认，排查时看不出是换行符 | `util::strip_frontmatter` 接受 CRLF + BOM（`split_inclusive('\n')` + `trim_end_matches(['\r','\n'])`）；回归测试 `validate_reads_crlf_frontmatter_and_its_platform_and_title` 用真实 `\r\n` 夹具 |
| 68 | **手写文档与 agent card 漂移**（`docs/agent-integration.md` 把 `publish` 说成群发、MCP 只列 9 个工具、退出码表漏 1；README/PRD/教程同样有旧数字；卡片是生成的，文档不是） | Agent 按文档操作 CLI 就会误判出口（把 freepublish 当群发不敢用/当成群发乱用），且没人发现 | `tests/doc_drift_test.rs` 把文档钉回 `agentcard::card_json()`：20 条命令逐条命中、12 工具+计数、输出/退出码契约、publish 措辞（禁 “群发 (publish)”/“Mass publish (publish)”）；改命令面必须同步 card + handbook + 两套 README + 教程 |
| 69 | **CLI 行为测试的沙箱里，`s.path(x)` 不是子进程 cwd**（子进程 `current_dir(s.work())`，`path()` 指沙箱根；用 `s.path("-").exists()` 断言「没有多余文件」→ 放了坏代码仍然全绿） | 假绿的守卫比没有守卫更糟 | 断言产物/残留文件一律用 `s.stray(name)`（查 `work()`）或 `s.read(name)`；`exec` 里任何「文件不该出现」的断言先确认查的是 cwd |
| 70 | **cfg 门控的发散调用后面还写 `Ok(())`**（`updater.rs` 的 `#[cfg(not(windows))] app.restart(); Ok(())`：`restart() -> !`，非 Windows 分支上尾表达式恒不可达 → `unreachable_code` 被 `-D warnings` 判编译失败；本机只编 Windows，永远看不到） | macOS/Linux 编译直接失败，发布产物缺两个平台 | 发散调用必须是**分支尾表达式**（`if cfg!(target_os="windows") { Ok(()) } else { app.restart() }`）；`return app.restart();` **同样报 unreachable**，别以为加 return 就没事。跨平台 lint 用 10 行独立 `rustc -D warnings` 探针在 $TEMP 先验证形状，再动真库 |
| 71 | **只看本地门禁就发版**（v0.17.0 起 `main` 的 CI 连续 6 次红（macOS+Linux 同一编译错误），本地 `cargo test --workspace` 一直全绿，期间还照常发了 v0.18.0） | 红代码持续入库、tag 指向不能在 CI 里编译的源码，且「已全绿」的证据是假的 | **发版前必查远端 CI**：`gh run list --workflow ci.yml -L 5`，main 不绿先修再打 tag；本地只有单平台时，跨平台 lint/编译问题只能靠 CI，别把「本地绿」当「全平台绿」 |

| 72 | **`.gitignore` 写 `assets/` + `!assets/icon/` 以为能放行图标母版**（git 不能重新包含被排除的父目录下的文件，否定规则静默失效；CHANGELOG 还声称已修复，`git ls-files assets` 一直为空，母版+品牌 logo 源只在一台电脑上，2026-12-15 评估才发现） | 全新 clone 无法复现图标，硬盘坏了母版即丢，且没人知道 | 忽略子项再否定目录：`assets/*` + `!assets/icon/` + `!assets/icon/**`；改忽略规则后必须 `git check-ignore -v` + `git status` 双验「该进的进、该挡的挡」，不能只看规则文本 |
| 73 | **安全边界只声明不强制**（`ASSISTANT_TOOLS` 只读白名单写了注释却不在 `call_tool_for_model` 分发处校验，模型返回什么名字就执行什么；`settings.json` 三个写入方各写各的，AI 保存抹掉 ComfyUI 配置、文件损坏回退空默认再被下一次保存清空，2026-12-15 评估实证） | 注释里的承诺在代码层不成立：恶意 provider 可删/推草稿、上传任意文件；用户配置静默丢失 | 声明必须配强制点+回归测试（白名单在分发入口拒绝名单外工具）；共享文件只有一个存储层（合并未知键、原子私有写、损坏拒覆盖保留原文件）；凡「故意不提供/只读/不静默失败」的注释，交付前 grep 强制点是否存在 |
| 74 | **评估报告放进仓库 `muse-work/` 触发 no_emoji 门禁**（报告里的勾选符号 U+2713 被全仓扫描抓到，本地测试红、CI 绿——muse-work 是 gitignore 的本地产物，CI 根本看不到） | 本地红 CI 绿的门禁训练人忽略它（与坑 52 同类） | gitignore 的本地目录（`.workbuddy-ai/`、`review/`、`muse-work/`）一律进 `no_emoji_test` 的 SKIP_DIRS；新增本地工作目录时同步三处：.gitignore、SKIP_DIRS、本文档 |
| 75 | **Node ESM 在 Windows 只认 file:// URL，且微信回调 URL 校验的 echostr 是密文**（`NODE_OPTIONS=--import C:\...\preload.mjs` 与 `import.meta.url === 'file://' + process.argv[1]` 均报 `ERR_UNSUPPORTED_ESM_URL_SCHEME`，测试从来没启动过；`/wx/auth-events` GET 若原样回加密 echostr，第三方平台配置 URL 校验必失败；WXBizMsgCrypt 若只验签不核对内嵌 appId，可接受错投密文） | 代码「写完了但没验证」，真机配置阶段才发现全链路不通；回调安全边界有洞 | 一律用 `pathToFileURL(p).href` 生成 ESM 路径；微信 GET 校验须验签+解密 echostr 后回明文（明文模式才原样回）；`decrypt` 后必须比对 `appId === componentAppId`；跨安全边界的测试用 nonce/DNS preload 而非在服务端留 `ALLOW_PRIVATE_*` 后门（反证：测试注入后门变量也必须被拒）。中文文件名经 GBK 误转会变成乱码名（如 `资质与配置清单.md` → `璧勮..._md`）导致 README 链接失效，迁移/入库前用 Python `os.listdir` 核对真实文件名 |
| 76 | **桌面端与同步工作台各写一套颜色 = 主题与视觉必然分叉**；Tauri 的 `frontendDist` 只打包 `gui/ui/`，无法直接引用仓库根 `design/tokens.css` | 改一处主题另一处不变；随手写字面色让暗色模式失效 | `design/tokens.css` 是唯一事实源，`gui/ui/tokens.css` 是生成副本（同步服务经 `/design/tokens.css` 白名单直读事实源）；`gui_governance_test.rs` 断言两者字节一致，并用 `design/legacy-hex-baseline.txt` 冻结桌面端 21 处历史字面色，禁止新增/改动；新 UI 一律用 `.ds-*` 原语与 `--ds-alias-*`，见 `DESIGN.md` |
| 77 | **本机 WebView2 159.0.4402.78 在带 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=...` 时白屏且端口不监听**（不带参数首屏能渲染，窗口置前/最大化后仍可能白屏；9-27 旧版 exe 对照同样复现，与前端代码无关） | 按 §3 的 CDP 验收法在本机失效，易误判为新 token 引入的白屏回归 | 本机桌面端浏览器级验收改走 demo 模式：`python -m http.server 8742 -d gui/ui` + `python tools/gui_demo_e2e.py`（10/10 全绿）；sync 工作台走 `python services/wxwright-sync/test/ui_e2e.py`（18/18 全绿，可见 Chrome + 真实服务 + 真实 CLI）。真机 exe 只做干净启动 + 截图确认，勿以带 CDP 参数的白屏判定产品故障 |
| 78 | **弹窗/卡片各自写宽度，且表驱动路由里漏 `await` 会把 Promise 序列化成 `{}`** | 桌面端出现 460/720/980px 三种 modal 宽度体感不一；`/api/auth-url` 返回空对象导致扫码按钮静默失效 | 所有弹窗统一 `--ds-dialog-w-responsive`、卡片统一 `--ds-surface-w-responsive`（见 `DESIGN.md` §2.1），禁止独立宽度与 `@media` 宽度特例；表驱动路由的异步 handler 一律 `async () => await ...` 或直接返回 Promise 给外层 `await handler(m)`，禁止把 async 函数结果直接交给 `sendJson` |
| 79 | **`wxwright convert --json` 的 `html` 是预览整文档（含 `<head><meta>` + 677px 外壳 section），不是草稿正文片段**；服务端拿它去 `validate` 会被 R-1.4（677px max-width）判 blocking（引擎自身 convert 输出 0 blocking、validate 判 3 blocking 的口径分叉） | 同步服务把整文档送草稿箱非法；合规阻断一上线就把所有 Markdown 同步 409 拒掉 | CLI `--json` 已增 `content_html`（未包裹片段，与 MCP draft_create 同源）；sync `convertMarkdown` 优先用它、旧版回退到剥离 `<body>` 与 677px 外壳；`validateHtml` 也先提片段再校验；改服务端校验/草稿内容时先确认送的是片段而非文档 |
| 80 | **Linux runner 的 `target/release/bundle` 里混有 Tauri 下载的 `linuxdeploy*.AppImage` 工具**；发布收集用 `*.AppImage` 与 `make-latest-json.py` 的 `pick(root,"*.AppImage")` 会把它当产物 | `release` job 在 Compose updater feed 失败（匹配到 3 个 AppImage），整条发布跳过 | 收集步骤只取 `wxwright*.AppImage` 且 `-not -name "linuxdeploy*"`；清单生成器改 `wxwright*.AppImage` / `wxwright*.deb`；改产物收集/updater 匹配规则后用含诱饵的假产物目录跑 `make-latest-json.py` 验证 |

## 8. 当前能力快照 / Feature map（2026-12-27，v0.19.0）

- 文章库（frontmatter 含 platform）/ 主题（3 内置 + AI 生成）/ 海报工坊 / 尺寸工坊 / 素材库 /
  SVG 组件库（侧边栏「组件」tab：8 组件+分类筛选+缩略卡一键插入+手风琴调参+AI 生成+传图/AI 生图占位+取色器；弹窗已退役）/
  AI 绘图双源（ComfyUI+云端）/ 真机样机（iPhone15Pro/Pixel8+深浅色）/
  宠物墨仔 / 合规徽标 / 渠道预览像素级分平台壳（wechat 方言 / xhs 笔记详情 / zhihu 文章页 /
  facebook 卡片 / instagram 帖子 / X 帖子 / linkedin 卡片，各按真实字号比例配色实现）/
  i18n / Agent 面板 / 公众号 API 绑定（GUI 推草稿按钮直通草稿箱）/ chart 图表引擎 /
  **主题变体**（role.variant 点分键，六族：quote.hero 短金句 / paragraph.lead 首段
  导语 / table.dense ≥5 列收紧 / list.tight ≥6 短项紧凑 / code.wide 长行缩排 /
  figure.portrait 竖图收窄居中，渲染期内容分类+双层合并，`roles::RoleDef.variants`
  是唯一事实源，AI 主题提示词自动教变体、save 兜底补默认、脚手架与内置主题均带
  样板）/ **斑马纹表格**（meta.table_zebra 开关 + table_zebra_bg token）/
  **AI 配图**（jobs kind `illustrate`：文本模型规划锚点插图位 → 云端
  生图 → 按平台画像 fit → 写回文章，工具栏火花按钮）/ **图像跨平台裁剪**
  （`img::fit_to_profile` + `PlatformSpec::image_profile()` + CLI `image fit`）/
  **在线更新**（右下角版本号即入口：启动 3 秒静默检查、每 6 小时复查、发现新版本
  变强调按钮，点击下载 + minisign 验签 + NSIS/AppImage/app 原地安装；`updater.rs`
  两个命令 + `update-progress` 事件；发布侧 `latest.json` 由
  `tools/make-latest-json.py` 合成，流程见 `docs/auto-update.md`）/
  **校验一键修复**（`fix.rs`：同一 `platform_audit` 判定 → 严格 JSON → 前后复核
  + 回喂二轮 + 撤销；`ai_fix_article` 命令走 spawn_blocking；撤销快照随
  文章切换/手工编辑/平台切换失效）/
  **发文 Agent 助手**（每轮注入 `platform_agent_brief` + 实时文章上下文；续写
  追加到末尾、护栏围栏、长文头尾上下文；润色/适配只允许替换正文；
  HTML 文章固定微信渠道）/
  **公众号连通性诊断**（绑定前实测 token；`wx_check` 显示昵称或 40164 的当前 IP，
  复制 IP/打开 MP 后台/重新检测；草稿箱与推送共用错误分类；绑定后自动切到公众号渠道）。
- 测试：Rust 283 passed + 7 live ignored（含设计系统治理）；sync 服务 26 条（mock 微信全链路，CI ubuntu 跑）；
  可见浏览器 E2E 20 条；桌面 demo E2E 10 条。版本 0.19.0（Cargo.toml + tauri.conf + app.js GUI_VERSION
  三处同步；三套 README 下载表已指向 0.19.0 资产，发版时由 release 工作流产出同名资产）。
- **CLI 是 Agent 的信源**：`crates/wxwright-cli/tests/cli_behavior.rs`（20 条端到端，
  跑真实二进制、沙箱化四个配置根、零网络零凭据）锁退出码/JSON 纯净/制品/门禁/凭据；
  `crates/wxwright-core/tests/doc_drift_test.rs` 把 `docs/agent-integration.md` + 两套
  README + 教程钉回 `agentcard::card_json()`。改任何命令面（命令、flag、退出码、工具数、
  freepublish/群发措辞）都要跑这两条，否则必红。
- 多渠道出口：`convert --platform <id>` 与 MCP `wxwright_export` 让 CLI/Agent 也能拿到
  小红书文案 / 知乎 Markdown（此前只有 GUI 能切平台）；`PlatformSpec.export_kind` 是
  该行为的唯一来源；`wxwright image fit --platform <id>` 把文章图集裁到目标平台
  主形态（`PlatformSpec::image_profile()`：富文本平台只钳宽、图片平台取首预设 cover）。
- 直接 HTML 双源模式：文章 frontmatter `format: html` → `pipeline_html`
  （normalize+validate 直通）；GUI 预览/推草稿/更新草稿同链路，CLI
  `convert --input-format html`，AI 助手按 articleFormat 切换提示词；HTML 模式
  图片门禁 = `htmlutil::paste_hostile_html_imgs`（quote-aware，唯一实现，
  `image_gate_test` 锁定调用数）。
- 发布绑定接口（social.rs）：X/LinkedIn 一键登录实装（PKCE/code flow + 本地回环监听 8761/8762 +
  keyring 存储，BYO 无云服务）；**投递层已实装**（X 4 图 media upload + LinkedIn
  registerUpload/预签名 PUT；`publish_all_bound` 同步发文；X access token 到期自动用
  refresh_token 续期，LinkedIn 无 refresh grant 过期即提示重登；发文图片只解析文章目录内
  路径）；Facebook/Instagram 仅凭据接口（登录流受审核墙/图床前置所限，
  可行性见 docs/social-publish-oauth-feasibility.md）；配置引导帮助中心 = 顶栏问号（HELP_CONTENT
  结构化双语，{zh,en} 对构造性保证双语齐全）。已知未做：Meta/Instagram API 发布出口（凭据
  接口已就绪，投递层未做）；demo 微信预览为静态 demo-preview.html（方言渲染在 Rust 引擎内，
  未在 JS 复刻）；AI 对话尚未迁移到 jobs.rs（有独立 harness，勿轻动）；Tauri 命令的
  路径收敛与 CSP 已于 2026-12-15 落地（严格 CSP、opener 限 Documents/wxwright、文件命令扩展名/大小守卫、ComfyUI 只认已存启动路径）。
- **共享设计系统**（`DESIGN.md` + `design/tokens.css` + `design/primitives.css`，2026-12-27）：参照 DeepSeek Harness / ZCode 建立 AI 可执行约束、三层 token、组件原语与三栏 AppFrame；桌面端与同步工作台消费同一套 token，治理测试防漂移并冻结历史字面色基线。
- **公众号扫码同步服务**（`services/wxwright-sync/`，2026-12-27 接管收尾并入仓）：独立零依赖 Node>=18 服务，走微信开放平台第三方平台官方授权（管理员扫码 → ticket/component_token/pre_auth_code → authorizer token 自动刷新），把排版好的 HTML 同步到草稿箱、认证企业号可 freepublish；含回调验签解密、全网发布检测被动回复、正文图上传换链、SSRF 防护、HttpOnly 会话与登录限速。16 条 mock 微信端到端测试全绿。**上线只缺资质与服务器配置**（企业认证、第三方平台权限集 11+7、备案域名+固定 IP；清单见其 `docs/资质与配置清单.md`），不做云端 cookie 托管与模拟登录。
- 发布链签名状态（2026-10-16）：Windows 侧休眠 PFX step 不变（Certum 走本地签，
  见 docs/code-signing.md）；**macOS 侧 release.yml 用 `APPLE_SIGNING_IDENTITY: '-'`
  让 tauri-bundler 对 bundle 做 ad-hoc 密封 + `codesign --verify` 门禁**（修复 v0.11.0
  dmg 在 Apple Silicon 报「已损坏」的事故，坑 49）；配 APPLE_* secrets 即升级
  Developer ID 全公证，流程零改动。macOS 矩阵现为 aarch64 + x86_64 两条 dmg
  （Intel 条目在 ARM runner 上交叉编译 `x86_64-apple-darwin`，与 CLI 矩阵同法；
  产物收集兼容 `target/<triple>/release` 布局），v0.11.2 起 Intel 用户有包。

## 9. 改动后的必做清单 / Pre-delivery checklist

- [ ] `cargo test --workspace` 全绿；JS `node --check` 全过
- [ ] 前端改动 → cache-bust v+1
- [ ] 新 UI 字符串 → zh+en 双语 + data-i18n（四种属性机制）——`gui_governance_test` 会自动查
- [ ] 新 Tauri 命令 → lib.rs 注册 + async/spawn_blocking 检查（注册漏了 `gui_governance_test` 会红）
- [ ] 改过 JS → `node --check` 每个 `gui/ui/*.js`（CI 已加此门禁）
- [ ] 无 emoji 混入产品文件
- [ ] release 构建同步 dist + 重启 GUI
- [ ] 发版时版本号三处同步（workspace Cargo.toml / tauri.conf.json / app.js GUI_VERSION）
- [ ] 更新器相关改动 → `tools/make-latest-json.py` 用假产物跑通（签名匹配 / 不匹配 / 无签名三条路径）
- [ ] CHANGELOG.md（Keep a Changelog 格式）+ 必要时 PRD §15 对照表
- [ ] **发版前**查远端 CI：`gh run list --workflow ci.yml -L 5`，main 必须绿再打 tag
      （本机只有 Windows，跨平台 `-D warnings` 编译错误只能在 CI 暴露，见坑 70/71）
- [ ] 浏览器/桌面截图证据交给用户
- [ ] git commit（含新踩的坑 → 更新本文档第 7 节）
