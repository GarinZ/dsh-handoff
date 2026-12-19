# @garinz/dsh-handoff

DeepSeek Harness（DSH）会话交接插件（v0.9.1）：把当前会话热交接到目标工作区的新会话（无需重启或刷新），并附带一份结构化简报。

**典型用途：**
- **换工作区不断档**：把历史、结论和下一步带到另一个项目，不用重头解释。
- **上下文快满重开**：不复制臃肿历史，只带简报开空白会话，占用清零。
- **交接顺手换模型**：只改新会话的 `provider` / `model` / `reasoning_effort`，不动默认模型。
- **自动续跑防双写**：`takeover` 先暂停源 goal 再启后继，避免两个会话同时改代码。
- **顺手旁问**：`/btw` 就当前上下文问一句，不写历史、不打断正在跑的活。

## 安装与前提

```bash
# 推荐：npm 最新版
dsh plugin --profile <profile> add @garinz/dsh-handoff
# 备选：GitHub release 标签
dsh plugin --profile <profile> add github:GarinZ/dsh-handoff#v0.9.1
# 本地源码（或在源码目录执行 dsh plugin --profile desktop add .）
dsh plugin --profile <profile> add /path/to/dsh-handoff
```

- **重启生效**：安装或升级后须重启 DSH。固定 tag 下 `dsh plugin update` 只报 `Already up to date`，升级请重新 `add` 新版本/tag。
- **浮层不见**：右下角进度卡未显示时刷新页面（DSH Web 壳用开发者工具执行 `location.reload()`）。
- **前提**：Node `>= 22.15`，已在 DSH `0.3.0-rc.4` 验证；宿主需提供 `sessionController`、`workspaceRegistry`、`sessionPersistence`（有 `commands` 时注册斜杠命令，缺失不影响工具）。

## 两种触发方式

- **斜杠命令（给人用）**：`/handoff`、`/handoff-summary`、`/btw`。**无需手写 `summary`**，插件用当前会话同模型发一次侧路请求自动生成简报（不写入原历史/记忆）。
- **让 Agent 调 `handoff_session`**：对话里直接提需求（尤其是换模型、`takeover`、`move` 或自动开工），由 Agent 填好**必填的 `target` 和 `summary`** 调用工具。

| 斜杠命令 | 作用 | 默认目标 |
| --- | --- | --- |
| `/handoff [自然语言]` | `full` 交接；源会话占用 ≥80% 自动降级为仅摘要 | 未写或认不出目标时，默认回**当前工作区** |
| `/handoff-summary [自然语言]` | `summary` 交接（仅简报，上下文清零） | 同上 |
| `/btw <问题>` | 基于当前上下文旁问，不开启回合、不写入记忆 | —（就在当前会话） |

- **秒回不阻塞**：命令立刻返回占位、释放输入框，右下角弹进度卡（状态、耗时、流式正文、停止），完成后原地更新命令结果。
- **一行自然语言**：描述目的地与简报重点，不是命令行参数；未写或认不出目标时默认在当前工作区新建会话，并在卡片和结果中注明（新旧会话都在当前工作区）；只有拿不到当前 `cwd` 时才报错。
- **不自动运行新会话**：命令完成后 `start_turn` 为 `false`，需切到目标工作区打开新会话继续。

## 核心选择：`history` 与 `mode`

### `history`（带多少历史）

| 策略 | 新会话内容 | 上下文压力 | 适用情况 |
| --- | --- | --- | --- |
| `full`（默认） | 完整历史 fork + 补充简报 | 继承源会话（含 preset） | 源会话健康，需要工具输出与原始细节 |
| `summary` | 空白会话 + 六节简报 | 从零开始 | 会话很大/快满、无主动压缩，或只要总结 |

**怎么选**：源会话装得下且要精确细节选 `full`；接近上限或想轻装重开选 `summary`（代价是丢掉简报外的原始细节）。

### `mode`（怎么对待源会话）

| 模式 | 源会话 | 后继会话 | `start_turn` 默认 | 关键限制 |
| --- | --- | --- | --- | --- |
| `copy`（默认） | 不动 | 新建独立会话 | `false` | 日常手工交接 |
| `move`（beta） | 本回合结束后迁走本身 | 无新建（同 id、全历史） | 不适用 | 仅 `full`；拒绝模型参数与 `agent_preset` |
| `takeover` | 先暂停源 goal 再建后继 | 新建后继会话 | `true`（等源回合结束） | 无 `goals` 服务时降级为 `copy` |

> `takeover` 下若源会话仍有 `paused` 的 goal 且已有后继，会拒绝重复交接并指回原后继（手动 resume 源 goal 后可再 takeover）。

## 常见工作流

### 1. 换工作区继续（`copy`）
在 A 仓库查清问题，去 B 仓库改代码并保留原会话：
```text
/handoff 交接给 ~/Project/b-repo，重点带走接口变更和复现命令
```
或直接对 Agent 说“把这个会话交接给 `~/Project/b-repo`”（默认 `copy` + `full`）。

### 2. 上下文快满，清空重开（`summary`）
在当前工作区开干净新会话（省略目标即回当前工作区）：
```text
/handoff-summary 下一步只修单测，写清剩余失败用例和已排除方向
```
换工作区并让新会话**立刻读取简报开工**（让 Agent 调工具，`start_turn: true`）：
```json
{
  "target": "~/Project/b-repo",
  "history": "summary",
  "start_turn": true,
  "title": "单测修复接力",
  "summary": "## 目标\n...\n## 下一步\n..."
}
```

### 3. 交接时换模型或思考等级
方案定好后交给快模型收尾，或只调思考等级：
```json
{
  "target": "~/Project/b-repo",
  "history": "summary",
  "provider": "<provider-id>",
  "model": "<model-id>",
  "reasoning_effort": "low",
  "agent_preset": "<preset-name>",
  "summary": "## 目标\n..."
}
```
以上 `provider` / `model` / `agent_preset` 请替换为本机实际可用的 id（`reasoning_effort` 如 `minimal` / `low` / `medium` / `high`）。只影响新会话、不改默认模型；单传 `reasoning_effort` 时保留新会话创建后已有的模型选择、只换思考等级；`agent_preset` 仅 `summary` 有效。

### 4. 无人值守 / 自动交接（`takeover`）
源会话挂着自动续跑的 goal，交接后只留一个执行者：
```json
{ "target": "~/Project/b-repo", "history": "summary", "mode": "takeover", "summary": "## 目标\n..." }
```
先暂停源 goal 再建后继，防止两份会话并发写同一目录；后继默认 `start_turn: true`，排队到源回合结束才启动。

### 5. 把当前对话本身搬去别的工作区（`move`，beta）
开错了工作区，把当前会话连同 id 和全历史一起迁走：
```json
{ "target": "~/Project/correct-repo", "mode": "move", "summary": "## 目标\n..." }
```
工具先返回 `queued: true`，迁移在**本回合结束时**执行，**结束前别关窗口**；目标即当前工作区时只补写简报不搬文件。

### 6. 顺手问一句，不打断工作（`/btw`）
任务进行中查一个报错或开关，不污染会话历史：
```text
/btw 刚才那个 403 是哪个开关没开？
```
不阻塞输入框，不写会话历史/记忆；可在右下角进度卡底部继续追问（同线程记住最近 12 组旁问，仅存内存、重启即失）。

## 给 Agent 的调用参考（`handoff_session`）

### 参数速查表

| 参数 | 类型 | 必填 | 默认值 | 说明与限制 |
| --- | --- | --- | --- | --- |
| `target` | string | **是** | — | 见下方规则；工具调用必填，不会默认当前工作区 |
| `summary` | string | **是** | — | 固定六节骨架，见下方写作纪律 |
| `history` | `"full"\|"summary"` | 否 | `"full"` | `full` 受 80% 上下文保护；`summary` 不受限 |
| `mode` | `"copy"\|"move"\|"takeover"` | 否 | `"copy"` | `move` 仅 `full`；`takeover` 无 `goals` 服务时降级为 `copy` |
| `provider` | string | 否 | 新会话默认 | 仅 `copy`/`takeover`；不可单独传（须配 `model`） |
| `model` | string | 否 | 新会话默认 | 仅 `copy`/`takeover`；省去 `provider` 时全库反查，唯一才用；不改默认模型 |
| `reasoning_effort` | string | 否 | 新会话默认 | 仅 `copy`/`takeover`；可单传，保留新会话当前的模型选择只换等级 |
| `agent_preset` | string | 否 | `summary`: 默认；`full`: 继承源会话 | 仅 `summary` + `copy`/`takeover` 有效；`full` 报错 |
| `title` | string | 否 | 继承/自动 | 给新会话起易辨认的标题 |
| `start_turn` | boolean | 否 | `copy`: `false`<br>`takeover`: `true` | `true` 时新会话跑一轮读简报；`takeover` 等源回合结束；`move` 不适用 |

### `target` 规则
- 接受绝对路径、`~` 开头路径、已注册工作区 `id`、精确工作区标题。**请传完整路径，不要用相对路径**：工具说明要求拒绝相对路径并改问用户；但 0.9.1 运行时未显式拦截，会按宿主进程当前目录解析，容易指错位置。
- 目录存在未注册会自动注册；目录不存在会先 `mkdir -p` 再注册。

### `summary` 六节骨架与写作纪律
用用户语言写，保留全部六个标题，空节写 `无`：
```markdown
## 目标          当前阶段要达成什么
## 决策          每条决定及理由
## 已完成        路径、命令、测试结果
## 剩余          未完成事项
## 关键上下文    确切路径、符号、报错原文、配置值
## 下一步        新会话第一条该做什么
```
- **只写对话事实**：不臆造路径、行号、命令或结论。
- **未知就明说**：关键细节不确定写“未知”并给最小验证步骤。
- **按模式取舍**：`summary` 须独立成立（写清要重开的文件与待复核结论）；`full` 保持紧凑，不复述已有记录。
- **不复述、不自指**：简报只放 `summary` 参数，不贴回聊天；不把“写简报/交接本身”列为进度或下一步。

### 上下文占用保护（估算占用 / 窗口）

| 占用比例 | `handoff_session`（`full`） | `/handoff`（命令） |
| --- | --- | --- |
| `< 50%` | 正常复制 | 正常复制 |
| `50%–80%` | 复制，并在返回值 `note` 中提示余量不多 | 正常复制（不显示余量提示） |
| `≥ 80%` | **拒绝**（不复制、不建目录），报数字并提示改用 `summary` | **自动降级**为仅摘要并在卡片/结果注明原因 |

`history: "summary"` 与 `/handoff-summary` 不受上述阈值限制。

> 0.9.1 中 `/handoff` 的命令卡片只展示最终交接结果，不展示 `handoff_session` 的 `note`；因此在 50%–80% 区间不会向用户显示余量提醒。需要这条提醒时请直接使用 `handoff_session`。

## 已知边界与注意事项

- **不可交接**：subagent 会话、无 `cwd` 会话、不足一问一答的会话都会被拒绝。
- **`full` 继承标记**：fork 出的会话带 `isSeeded: true`，依赖自身事件的统计会把继承部分算作前人历史；`summary` 无此问题。
- **`takeover` 进程内排队**：交接后、源回合结束前若重启 DSH，后继不会自动启动（简报仍在，手动发消息即可继续）。交接链记录在 `$DSH_HOME/handoff/state.json`（`DSH_HOME` 默认 `~/.dsh`），仅用于观测与防重复、链深不设上限；源无 goal 时仍返回 `sourceStopped: true`。
- **`move`（beta）边界**：仅支持 `full`；回合结束迁移失败只记日志，源会话留在原地仍可用。
- **模型校验**：创建前校验组合；只给 `model` 反查不到或命中多个 provider 会报错并要求显式 `provider`；不改用户默认模型。
- **侧路请求**：缺 `llm` 服务或会话无请求记录时直接报原因，不回退到主对话；达到模型默认输出上限时会明确标注已截断。
- **升级与刷新**：依赖 DSH 内部接口，升级 DSH 后先在临时会话验证；日志即时落盘，个别侧栏状态可能需切工作区或刷新页面。

## 许可与链接

MIT License · [GitHub](https://github.com/GarinZ/dsh-handoff) · [Issues](https://github.com/GarinZ/dsh-handoff/issues) · [npm](https://www.npmjs.com/package/@garinz/dsh-handoff)
