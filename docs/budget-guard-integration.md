# 与 budget guard 的配合（已应用，2026-12-13）

> **2026-12-13 12:08 更新：本文以下内容描述旧的「硬编码 takeover」方案，已过时。**
> guard 现已改为感知式：运行时从 tools 注册表读取 `handoff_session` 的 `mode`/`history` enum 与其余参数，由模型自行选择；不再要求 handoff >= 0.8.0，也不再硬编码 `takeover`。
> 当前实现与验证见 `/Users/garin/.dsh/local-bundles/dsh-budget-guard/README.md` 的 Automatic handoff 段。
> desktop 已于 2026-12-13 13:02 重启（pid 45088），加载 guard 1.2.0 与 handoff 0.8.0；guard 日志 `plugin-loaded` 时间为 05:02:08Z。
> 2026-12-13 13:08 已把 handoff 0.9.0 tarball 装进 desktop profile；当前桌面进程仍加载 0.8.0，下次重启后生效。

本文记录 budget guard 早期如何把自动交接指向 `takeover`，以及 2026-12-13 的隔离验证与本机部署状态。

## 历史状态（2026-12-13 11:45，已被上面的感知式方案取代）

- guard 源码已改：`/Users/garin/.dsh/local-bundles/dsh-budget-guard/index.js:43-44`。
- guard 单测：`node --test budget-guard.test.mjs` → 11 tests / 11 pass / 0 fail。
- desktop profile 的 `@garinz/dsh-handoff` 已从 0.7.4 升到 0.8.0，来源是本机 tarball：
  `/Users/garin/.dsh/local-bundles/garinz-dsh-handoff-0.8.0.tgz`，profile 记 `file:` 依赖。
- **0.8.0 尚未 npm publish、尚未合入 master**；当前是让运行环境先自洽的临时安装。
- guard 与 handoff 都是进程启动时加载：文件改动和 profile 升级都要等 DSH 重启才生效。重启后新 guard 文本与新 handoff 0.8.0 同时生效，不会出现「新文案 + 旧 enum」的错配。
- 运行中的 DSH 仍是旧进程；本会话没有被重启，也没有被交接。

## 问题

旧 hard 文案让模型调用 `handoff_session(history: "summary", start_turn: true)`，但没有指定 `mode`，于是走默认 `copy`：源会话的 goal 不暂停，`turn/end` 后 goal-round-driver 继续自动续轮，源会话与后继会话同时存活——正是 2026-12-13 凌晨 R4 生成 22 个会话、多个 writer 改同一 worktree 的成因。

budget guard 不需要理解 goals：把文案指向 `takeover`，暂停由 handoff 插件在创建后继前完成。

## 已应用的文案

`index.js:43-44`：

```js
const SOFT_TEXT = '[BUDGET-SOFT] 已达软阈值，请立刻完成当前原子改动、运行 verify_cmd 并准备收口；需要换场时调用 handoff_session(mode: "takeover", history: "summary", start_turn: true)，不要用 mode: "copy" 做自动交接。禁止开启新调查。'
const HARD_TEXT_ROOT = '[BUDGET-HARD] 触发硬熔断：立即停止新增改动，写五段简报并调用 handoff_session(mode: "takeover", history: "summary", start_turn: true) 换场；takeover 会先暂停本会话的 goal，不要再用 mode: "copy" 做自动交接，也不要再创建新 goal；不要向用户求助。'
```

`HARD_TEXT_CHILD` 不变（子会话没有交接资格）。`ALLOWED_TOOLS` 仍含 `run_code` 与 `handoff_session`；guard 仍不读 goals、不校验 `mode`，模式选择由主模型根据工具描述与注入文本决定。

## 前置条件

- `@garinz/dsh-handoff` 必须 **>= 0.8.0**。旧版 `mode` enum 只有 `copy|move`，传入 `takeover` 会被参数校验拒绝，交接直接失败。
- 升级 handoff 与改 guard 必须一起生效（同一次重启）。只改 guard 会留下不兼容组合。

## 单测覆盖

`budget-guard.test.mjs` 新增 `noticeText(decision)`（从 `content[].text` 取原始文本，不能用 `JSON.stringify`，引号会被转义）和测试 `soft and root hard notices direct automatic handoff to takeover mode`：

- soft 文案含 `handoff_session(mode: "takeover")`，且不再出现旧的 `handoff_session(history`。
- hard root 文案含 takeover，并明确「不要再用 mode: "copy" 做自动交接」。
- soft 与 hard 用独立 ctx 触发（hard 激活时 soft 不注入，见 `index.js:311` 的 `if (!hard && ...)`）。

硬熔断的真实模型行为没有单独跑 live e2e；hard 路径与 soft 共用同一文案替换逻辑，当前只有单测覆盖。

## 隔离 DSH_HOME 自动交接 e2e（2026-12-13 11:41）

环境：

- `T=/tmp/dsh-budget-e2e.2fIE62`，web profile `e2eweb`。
- handoff 用 0.8.0 tarball 安装，guard 用 `link:` 安装。
- 启动参数：`DSH_HOME=$T DSH_PERMISSION_MODE=danger-full-access DSH_BUDGET_GUARD_SOFT_STEPS=2 DSH_BUDGET_GUARD_HARD_STEPS=200 DSH_BUDGET_GUARD_HARD_TOKENS=10000000`。
- 模型凭据通过启动脚本里的 `source ~/.zshrc` 取得 `DEEPSEEK_API_KEY`。

结果：

- 源会话 `session-db9a4b8c-ecf7-4905-88a7-d24b0adb16ea`，goal `goal-4121a1f8-195d-4fac-96d6-c30b7b3a8330`（revision 1，active）。
- 收到软提示后，模型实际调用：
  `handoff_session({target: "/tmp/dsh-budget-e2e.2fIE62", mode: "takeover", history: "summary", start_turn: true})`。
- goal 在创建后继前暂停：`pause phase=paused revision=2`。
- 返回关键字段：`mode: "takeover"`、`sourceStopped: true`、`sourceGoal.phaseBefore: "active"`、`sourceGoal.phaseAfter: "paused"`、`chain: {rootId: "session-db9a4b8c-...", depth: 1}`、`queued: true`、`briefAttached: true`、`turnStarted: false`，note 说明「已在创建后继前暂停源会话的 goal（revision 2），它不会再自动续跑」。
- 子会话 `session-16102ee1-2713-4fd2-afe5-88b3cf5776e8`，工作区 `/private/tmp/dsh-budget-e2e.2fIE62`。
- `$T/handoff/state.json`：`handoffs["session-16102ee1-..."] = {from: "session-db9a4b8c-...", at: 1797133296056, rootId: "session-db9a4b8c-...", depth: 1}`。
- 源会话 `turn/end`（seq 78）先完成，子会话随后启动；子会话 seq 23 收到交接简报，seq 24 收到新的 `[BUDGET-SOFT]` 文案，随后写文件，`turn/end`（seq 81）完成。

这证明：软提示的新文案确实进入模型上下文，模型选择了 takeover，源 goal 被暂停，后继收到简报并继续，没有出现两个 writer 同时改同一工作区。

注意：第一次对话里模型收到软提示后判断「无需换场」，直接 `update_goal complete`，没有 handoff。`SOFT_TEXT` 的「需要换场时」是条件句，模型可以自行收口；这不是 guard 失效。第二次对话用明确的多步任务才触发自动交接。

## 部署顺序

1. 确认 handoff 0.8.0 已在目标 profile 安装（本机 desktop 已完成，来源为本地 tarball）。
2. 重启 DSH，让 handoff 0.8.0 与 guard 新文案同时加载。
3. 在 scratch 工作区做一次真实接管 smoke：新建 goal，调用 `handoff_session(mode: "takeover", history: "summary", start_turn: false)`，确认源侧出现「已暂停的目标」、`$DSH_HOME/handoff/state.json` 有记录、子会话存在。
4. npm 发布 0.8.0 后，把 desktop 的 `file:` 依赖换成 `@garinz/dsh-handoff@0.8.0`，再重启一次。

## 回滚

两处必须一起回滚：

1. 把 `index.js:43-44` 恢复为旧文案：
   - `SOFT_TEXT = '[BUDGET-SOFT] 已达软阈值，请立刻完成当前原子改动、运行 verify_cmd 并准备收口，禁止开启新调查。'`
   - `HARD_TEXT_ROOT = '[BUDGET-HARD] 触发硬熔断：立即停止新增改动，写五段简报并调用 handoff_session(history: "summary", start_turn: true) 换场；不要向用户求助。'`
2. `dsh plugin --profile desktop add @garinz/dsh-handoff@0.7.4`，重启。

只回滚 handoff、不恢复 guard 文案，会让自动交接在旧 enum 上失败。`state.json` 只是记录，不回滚也不影响 copy/move。

## 相关文件

- guard：`/Users/garin/.dsh/local-bundles/dsh-budget-guard/index.js`、`budget-guard.test.mjs`、`README.md`。
- handoff：`/Users/garin/Project/llm/dsh-handoff/docs/release-plan.md`、`docs/takeover-design.md`。