# DESIGN.md — wxwright 设计系统（AI 可执行约束）

> 本文件是 wxwright 全部前端界面的设计事实源，适用于 `gui/ui/` 桌面客户端与
> `services/wxwright-sync/public/` 网页工作台。改任何 UI 前必读。
> 参照 DeepSeek Harness 的三层 token / Slot 思想与 ZCode 的 `DESIGN.md`
> 纪律制定；违反本节最高优先级约束属于 **design-system defect**，不是风格偏好。

## 0. 最高优先级约束（must / never）

1. **Never 写字面颜色、字面字号、字面圆角、字面间距。** 一切视觉值必须来自
   `design/tokens.css` 的语义变量。例外仅允许：品牌 SVG 源文件、内联图标的
   `currentColor`、以及明确注释的 `/* token-exception: <理由> */`。
2. **Never 自创应用骨架或交互范式。** 新页面先对齐本文件第 3 节的三栏 AppFrame
   与主流 Agent 应用（DeepSeek Harness / ZCode / Claude Code Desktop）的常规做法：
   侧栏导航、主工作区 + 输入区、右侧详情面板、确认弹窗、状态标签。
3. **Never 在功能组件 CSS 里写主题选择器**（`.dark` / `body[data-theme]` 等）。
   明暗切换归主题所有方，功能组件只消费 `--ds-alias-*`。
4. **Never 改 `html` 根字号。** 用户字号只经 `--ds-ui-font-size` 单变量缩放；
   几何（间距、圆角、图标）使用固定 px，与字号解耦。
5. **Never 绕过组件原语。** 按钮、输入框、下拉、标签、状态点、提示、弹窗、
   Toast 一律复用 `design/primitives.css` 中的 `.ds-*` 类；不得按外观新造一套。
6. **新增 UI 字符串必须双字典**（`gui/ui/app.js` 的 `I18N` zh + en）或静态
   `data-i18n*`；并遵守 `AGENTS.md` 铁律 4、5（缺 key 返回 key 名、递增 `?v=`）。
7. **禁止 emoji 及勾选框符号**（U+2610/2611/2713 等），见 `AGENTS.md` 铁律 3。

## 1. Token 三层（`design/tokens.css` 是唯一事实源）

| 层 | 前缀 | 消费者 | 规则 |
|---|---|---|---|
| 静态色阶 | `--ds-static-*` | 仅 token 文件自身 | 中性 0–1000、强调 50–900、语义色阶；不直接用于组件 |
| 语义别名 | `--ds-alias-*` | **所有功能组件** | 表面、文本、边框、强调、反馈、交互、滚动条、代码/Diff |
| 组件特定 | `--ds-specific-*` | 组件声明自身填充 | 侧栏行、消息气泡、输入壳、弹层材质、选择器 |

主题切换：`html[data-ds-theme="dark"]`（与 DSH 的 `body[data-ds-dark-theme]`
同语义，由主题所有方统一投影）。同一套别名在明暗两档各自完整定义；
组件不感知当前处于哪一档。

向后兼容桥接：`gui/ui/styles.css` 既有变量（`--accent`、`--bg`、`--text`、
`--border`、`--ok`、`--warn`、`--err`、`--radius`、`--font`、`--mono` 等）
在 `design/tokens.css` 中映射到 `--ds-alias-*`，保证 4100 行既有前端零改动即可
继承新主题；新代码一律直接使用 `--ds-alias-*`，不再扩展旧变量集。

颜色级联（`--ds-alias-surface-*`）：`background < surface < card < popover`。
**层级靠背景对比与 1px hairline，不靠阴影。** 阴影仅四级：无 / border / md（浮层）/ lg（dialog）。

## 2. 排版、几何与动效

- **字阶（封闭刻度）**：只允许 `--ds-text-xl / lg / base / caption / sm / xs / 2xs`，
  七档由 `--ds-ui-font-size`（默认 14px，钳位 12–20px）`calc()` 派生。
  禁止 `text-[13px]`、内联 `font-size` 或 Tailwind 默认刻度。代码 / Diff / 终端
  可用 `--ds-font-mono` 配 `--ds-text-sm`。
- **字体栈**：正文 `--ds-font-sans`（系统字体 + CJK 回退）；等宽 `--ds-font-mono`
  **必须显式插入 Microsoft YaHei / PingFang SC / Noto Sans CJK SC**，
  否则 Windows 上 Consolas 无中文字形会落宋体。
- **间距**：4px 基准（4 / 8 / 12 / 16 / 24 / 32），变量 `--ds-space-*`。
- **圆角**：`xs 2 / sm 4 / md 6 / lg 8 / xl 12 / full`；`xl` 白名单仅主输入壳、
  Dialog、Toast 与品牌底盘。
- **控件尺寸**：按钮 `sm 24 / md 28 / lg 32`，图标 `16`，侧栏行高 `32`。
- **动效**：`150–200ms ease-out`；必须保留键盘焦点可见性（`:focus-visible`）
  与 `@media (prefers-reduced-motion: reduce)` 降级。

## 2.1 统一响应式容器（体感一致的最高约束）

**所有弹窗、对话框、卡片与 Toast 只使用两个宽度 token，禁止各页面自定义宽度：**

| Token | 值 | 用途 |
|---|---|---|
| `--ds-dialog-w-responsive` | `min(calc(100vw - 2 * --ds-space-4), --ds-dialog-w)`（`--ds-dialog-w: 560px`） | 全部弹窗：确认框、登录卡、设置、帮助、Agent/MCP 引导、Toast |
| `--ds-surface-w-responsive` | `min(100%, --ds-surface-max-w)`（`--ds-surface-max-w: 960px`） | 所有内容卡片，宽屏居中、窄屏跟随容器 |

- 桌面端 `.modal` / `.modal-sm` / `.modal-lg` 与工作台 `.ds-modal` / `.login-card`
  **必须映射到同一个 `--ds-dialog-w-responsive`**；变体类名保留语义但不改宽度，
  响应式收窄由公式统一完成，不再写 `@media` 宽度特例。
- 弹窗遮罩统一 `padding: var(--ds-space-4)`、圆角 `--ds-radius-xl`；
  卡片统一 `--ds-surface-w-responsive`、圆角 `--ds-radius-lg`、1px hairline。
- Details 侧面板属于 AppFrame 几何（360px），不是弹窗，其内部保持同一间距与圆角节奏。
- 新增弹窗/卡片若出现独立 `width`/`max-width` 字面值，按 design-system defect 退回。

## 3. 应用框架（三栏 AppFrame）

```
+----------------------------------------------------------------------+
| Topbar / Titlebar (40px, 品牌 + 全局操作)                              |
+---------+--------------------------------------+----------------------+
| Sidebar | Main (会话 / 稿件工作区 + Composer)    | Details (可选, 右侧)  |
| 264px   |                                      | 360px 默认           |
| 最小宽   |                                      | 属性 / 发布状态 / 审查 |
| 收起后   |                                      | 收起 -> 0px          |
| 56px    |                                      |                      |
| 控件导轨 |                                      |                      |
+---------+--------------------------------------+----------------------+
```

- **侧栏**：默认宽与拖拽最小宽均为 `264px`；收起保留 `56px` 控件导轨，
  展开入口始终可见。顶部统一为「新建 / 搜索 / 扩展或设置」，其下分组列表
  （置顶、项目/稿件、最近），列表行格式为「主标题 + 元信息 + 状态/操作」。
- **右侧 Details**：可关闭；窗口变窄时按「让位链」先收缩 Details 至 0 并自动
  关闭，不改动用户拖拽偏好；窗口变宽后恢复。侧栏拖拽边界用不可见命中条。
- **面板几何是临时状态**：刷新后恢复侧栏默认宽、Details 关闭，**不写 localStorage**；
  切换会话/稿件时 Details 先关闭再绘制。
- 侧栏 / 主区 / Composer / Details 均通过具名插槽挂载（DSH Slot 思想）：
  任何新增面板先声明插槽名与授权子组件，禁止直接往骨架里塞私有 DOM。

## 4. 组件原语（`design/primitives.css`）

| 类 | 用途 | 状态 |
|---|---|---|
| `.ds-btn` (+ `--primary/--ghost/--danger`, `--sm/--lg`) | 按钮 | hover / active / disabled / focus-visible |
| `.ds-input`, `.ds-textarea`, `.ds-select` | 表单控件 | focus / invalid / disabled |
| `.ds-pill`, `.ds-tag`, `.ds-state-dot` | 状态与元数据 | ok / warn / err / wait |
| `.ds-card`, `.ds-panel` | 表面层级 | 仅边框 + 背景差 |
| `.ds-toast`, `.ds-modal` | 反馈与确认 | 确认按钮文案遵守平台上限（如 wx.showModal 4 字） |
| `.ds-appframe`, `.ds-sidebar`, `.ds-main`, `.ds-details`, `.ds-rail` | 三栏骨架 | 让位链收敛 |

原语只使用 `--ds-alias-*` 与 `--ds-specific-*`；业务组件由原语组合，不新增
平行样式体系。图标统一用内联 SVG `stroke="currentColor"`，不手绘品牌标
（见 `AGENTS.md` 铁律 7、10）。

## 5. 治理与验收

- 改 UI 前：读本文件 + `design/tokens.css` + `design/primitives.css`。
- 改 UI 后必须验证：
  1. `node --check` 所有 JS；`cargo test --workspace` 全绿；
  2. 明 / 暗两档各查一次主要页面（无字面色、无未读对比）；
  3. 桌面端递增 `gui/ui/index.html` 的 `?v=`（铁律 5）；
  4. `gui/ui/` 新增字符串同步 zh + en 字典（治理测试自动守卫）；
  5. 全仓 `no_emoji_test` 通过。
- 违反本文件的 PR 应退回修 design-system defect，不接受「只是样式偏好」。
