# 与 budget guard 的配合（方案，待用户确认后应用）

本文只描述改动与顺序；**在用户确认前不修改任何正在运行的安装**。

## 现状

文件：`/Users/garin/.dsh/local-bundles/dsh-budget-guard/index.js`

- `:43` `SOFT_TEXT = '[BUDGET-SOFT] 已达软阈值，请立刻完成当前原子改动、运行 verify_cmd 并准备收口，禁止开启新调查。'`
- `:44` `HARD_TEXT_ROOT = '[BUDGET-HARD] 触发硬熔断：立即停止新增改动，写五段简报并调用 handoff_session(history: "summary", start_turn: true) 换场；不要向用户求助。'`
- `:65` `ALLOWED_TOOLS = new Set(['run_code', 'handoff_session'])` —— hard 熔断下 handoff 仍可执行。
- `:265` 每个 `turn/start` 重置 `softFired`，所以软提示每回合最多一次、到 60 步再次注入。
- `:310-324` 软提示注入；`:331-358` hard deny。

## 问题

hard 文案让模型调用 `handoff_session(history: "summary", start_turn: true)`，但没有指定 `mode`，于是走默认 `copy`：源会话的 goal 不暂停，`turn/end` 后 goal-round-driver 继续自动续轮，源会话与后继会话同时存活——正是 2026-12-13 凌晨 R4 生成 22 个会话、多个 writer 改同一 worktree 的成因。

budget guard 不需要理解 goals：把文案指向 `takeover`，暂停由 handoff 插件完成。

## 前置条件

- 必须先把 `@garinz/dsh-handoff` 升级到 **>= 0.8.0**（takeover 随该版本发布），再改 guard 文案。
- 旧版插件的 `mode` enum 只有 `copy|move`，传入 `takeover` 会被参数校验拒绝，交接直接失败。

## 建议替换（两行常量，其余不动）

```js
const SOFT_TEXT = '[BUDGET-SOFT] 已达软阈值，请立刻完成当前原子改动、运行 verify_cmd 并准备收口；收口时调用 handoff_session(mode: "takeover", history: "summary", start_turn: true) 换场（插件 < 0.8.0 不支持 takeover 时退回默认 copy）。禁止开启新调查。'
const HARD_TEXT_ROOT = '[BUDGET-HARD] 触发硬熔断：立即停止新增改动，写五段简报并调用 handoff_session(mode: "takeover", history: "summary", start_turn: true) 换场；takeover 会先暂停本会话的 goal，不要再创建新 goal；不要向用户求助。'
```

`HARD_TEXT_CHILD` 不变（子会话没有交接资格）。

## 行为核对

1. hard deny 仍放行 `run_code` 与 `handoff_session`，所以熔断后交接能执行。
2. takeover 的 `start_turn` 默认 true 但延迟到源会话 `turn/end`：工具调用返回后回合正常结束，子会话才收到简报，不会出现两个 writer。
3. 源 goal 在交接前 paused；如果后继没创建成功，handoff 用 pause 返回的 revision 恢复，源会话不会卡死在 paused。
4. 交接链写入 `$DSH_HOME/handoff/state.json`；链深超过 20 层时 takeover 直接拒绝，不产生新会话。

## 隔离验证（不碰运行中的 profile）

```bash
T=$(mktemp -d /tmp/dsh-budget-e2e.XXXXXX)
DSH_HOME=$T dsh --profile e2e --from-default-profile web headless  # 建模板（按 DSH 版本语法调整）
DSH_HOME=$T dsh plugin --profile e2e add /Users/garin/Project/llm/dsh-handoff
DSH_HOME=$T DEEPSEEK_API_KEY=... DSH_BUDGET_GUARD_SOFT_STEPS=2 dsh --profile e2e --no-open --port 0
```

触发软阈值后检查：UI 出现「已暂停的目标」、子会话被创建并收到简报、`$T/handoff/state.json` 有一条 `depth: 1`。

应用顺序：升级 handoff → 隔离验证 takeover → 改 guard 两行 → 重启 DSH → 在 scratch 工作区做一次真实交接。

## 回滚

恢复上面两行常量并重启；已写下的 `state.json` 只是记录，不回滚也不影响 copy/move。