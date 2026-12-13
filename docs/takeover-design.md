# takeover 交接模式设计（已实现）

状态：**已实现并验证，0.8.0 尚未 npm publish**。分支 `feat/takeover`，基于 `rollback/official-0.7.4`（7a21a77）；desktop profile 已临时安装 0.8.0 tarball，等 npm 发布后替换为版本依赖。

## 1. 要解决的问题

2026-12-13 凌晨，R4 一个源会话分叉出 22 个 root。链路是：

1. `handoff_session` 的 `copy` 不改动源会话；
2. 源会话的 goal 在 turn/end 后由 goal-round-driver 自动续跑；
3. budget-guard 每个 turn 重置 `softFired`，到 60 步再次注入 soft 提示；
4. 系统提示规定 soft 时 handoff，交接简报又教后继 `create_goal`；
5. 如此往复，每个 root 都带着一个会继续跑 goal 的源。

需要的新语义：**创建后继的同时停止源会话的自动续跑**。手动 fork 而保留源会话仍然合法，因此不能一刀切。

## 2. 非目标

- 不做全局 worktree lease，不用写锁阻止第二个 root（用户已否决）。
- 不取消源会话已派发的子代理。
- 不把源 goal 转移/继承给后继（后继自己决定是否 create_goal）。
- 不改 `move` 的既有行为。

## 3. API

`mode` 从 `copy | move` 扩为 `copy | move | takeover`，默认 `copy`。

```jsonc
{
  "target": "...",
  "summary": "...",
  "history": "full | summary",
  "mode": "copy | move | takeover",
  "start_turn": true,
  "title": "..."
}
```

- `history` 与 `mode` 正交：`takeover` 支持 `full`（fork）和 `summary`（新建空白会话）。
- `takeover` 与 `move` 互斥：`mode=move` 时忽略/拒绝 takeover 语义，明确报错，避免“迁移自己又停自己”的歧义。
- 不新增 `stop_source` 或 `pause_source_goal` 开关：需要“fork 但源继续”时用 `copy`；需要“停源”时用 `takeover`。
- `start_turn` 默认值按模式区分：`copy`/`move` 仍默认 `false`；`takeover` 默认 `true`，但**延迟到源 turn/end 才启动后继**，避免同一 turn 内两个 writer。显式 `start_turn=false` 时只写简报。

## 4. takeover 执行顺序

入口在 `index.js:400` 的 `execute`，分叉点在 `index.js:478-482`（summary）与 `index.js:491`（fork）之前。

1. 校验 target/summary/session（现有逻辑不变）。
2. 解析 workspace（现有 `resolveTarget`）。
3. 读 chain 状态，记录当前 root/depth；链深不设限，检查后直接继续。
4. `ctx.get("goals", false)`：拿不到 goals 服务时降级为旧 copy 行为，返回 `sourceStopped=false` 并说明原因（没有 goal 服务就没有 goal-round driver，源不会自动续跑，降级是安全的）。拿到服务但 `goals.get` 抛出 `GOAL_AGENT_NOT_LIVE` 以外的错误时**失败关闭**：取消交接并报错，避免“报告已停源、实际仍在续跑”。
5. `goals.get(exec.agent)` 读源 goal；`GOAL_AGENT_NOT_LIVE` 时通过 `ctx.agents.get` 找到源会话的 live agent 重试一次，仍解析不到则取消交接；没有 goal 视为“无需暂停”。
6. 重复交接检查：状态里有该源的 takeover 记录，且源 goal 当前仍是 `paused` 时拒绝，并返回原后继 id。用户 `resume` 源 goal、goal 已 `complete`、或源已没有 goal 时，允许新的交接。
7. `goals.pause(agent, { id, revision })`；`GOAL_STALE_REVISION` 时重新 `get` 并重试一次，其他错误直接失败。
8. 创建后继（fork 或 summary-only）、重定位、rename、暂存 chain 记录。
9. 附简报；`start_turn` 时把启动动作排到源会话的 `turn/end`（复用 `index.js:1013` 的监听），由 `controller.prompt` 启动。
10. 返回结果。

### 4.1 失败与补偿（关键）

暂停发生在创建后继之前，因此：

- **pause 失败**：不创建后继，直接报错。
- **创建后继之前失败**（fork 抛错、summary 的 `controller.create` 抛错）：用 pause 返回的**新 revision** 调 `goals.resume` 补偿。
- **后继已创建之后失败**（重定位失败、附简报失败、prompt 失败）：**不 resume**。此时源必须保持停止，否则又出现两个 writer；错误里带上后继 id，让用户去后继里继续或手动恢复。
- `resume` 可能因 `roundsStarted >= maxGoalRounds` 失败（`dsh-goal/src/index.ts:378-383`）。补偿失败时错误信息必须写明“源 goal 仍为 paused，原因是轮次预算已耗尽”。

### 4.2 revision 细节

`pause` 返回的 GoalView 已经 `revision + 1`（`dsh-goal/src/index.ts:520-525`、`:529-542`），`expectCurrent` 会拒绝旧 revision（`:459-468`）。补偿必须使用 `paused.revision`，不能用 pause 前的 `sourceGoal.revision`；仓库旧的 `fix/handoff-ownership` 分支在 `lib/ownership.js:205` 用的是旧 revision，这是个会静默失败的 bug，不要照抄。

### 4.3 为什么 pause 不会中断当前 turn

我们在源 agent 的工具调用里调 `goals.pause`。goal-round-driver 只在 `change.operation === 'pause' && agent.status === 'running' && ctx.agents.currentInitiator() !== agent` 时 cancel 当前 turn（`dsh-goal-round-driver/src/index.ts:302-313`）；工具调用由该 agent 发起，initiator 就是它，所以当前 turn 继续跑完并返回工具结果。pause 后 `drivable()` 为 false（`:106-108`），turn/end 不会再排新的 goal round。

## 5. 链深与状态文件

- 路径：`${DSH_HANDOFF_STATE_DIR ?? ~/.dsh/handoff}/state.json`，可用 `DSH_HANDOFF_STATE_DIR` 覆盖（测试用）。
- 结构：`{ version: 1, handoffs: { [childId]: { from, at, rootId, depth } }, updatedAt }`；按后继 id 建键，每个后继只有一条 takeover 父边，避免同一源二次交接覆盖历史链。
- 原子写：同目录临时文件 + `rename`。
- 修剪：写入时保留最近 1000 条、丢弃 30 天前的记录。
- 只有 `mode=takeover` 且 `sourceStopped=true` 才写 `handoffs` 记录（键为后继 id）；`copy`/`move` 不写，避免污染重复检查。
- 链深只沿 takeover 边计算：previous 是 `handoffs[sourceId]`（当前源作为后继的那条父边），`rootId = previous?.rootId ?? sourceId`，`depth = (previous?.depth ?? 0) + 1`。
- 不设上限：按用户 2026-12-13 的决定，链深只记录与展示，不参与拒绝；`DSH_HANDOFF_MAX_CHAIN_DEPTH` 已移除。

## 6. 返回值

在现有字段上新增（`RESULT_SCHEMA`，`index.js:100-118`）：

```jsonc
{
  "mode": "copy | move | takeover",
  "sourceStopped": true,
  "sourceGoal": { "id": "goal-...", "phaseBefore": "active", "phaseAfter": "paused" },
  "chain": { "rootId": "session-...", "depth": 1 },
  "note": "..."
}
```

- `sourceStopped=false` 只出现在“没有 goals 服务、降级为 copy”时，`note` 必须说明降级原因。源 goal 不存在或本来就不在 active（paused/complete）时返回 `sourceStopped=true`、省略 `sourceGoal`，`note` 说明没有可暂停的 goal。
- 后继延迟启动时返回 `turnStarted=false`、`queued=true`，`note` 说明“源 turn 结束后启动”。

## 7. 兼容矩阵

| 场景 | 行为 |
| --- | --- |
| copy + full | 完全不变，不读 goals，不写状态 |
| copy + summary | 完全不变 |
| move + full | 完全不变 |
| takeover + full | pause → fork → 重定位 → 简报 → 源 turn/end 启动 |
| takeover + summary | pause → create → 简报 → 源 turn/end 启动 |
| takeover，无 goals 服务 | 等同 copy，`sourceStopped=false` |
| takeover，源无 goal | 不 pause，`sourceStopped=true`（没有可续跑的东西） |
| takeover，源 goal 已 paused/complete | 不 pause，`sourceStopped=true`，`phaseAfter` 保持原值 |
| takeover，重复交接且源仍停止 | 拒绝，返回原后继 id |
| takeover，链深任意 | 允许，记录实际 depth（不设上限） |

## 8. 测试计划

### 8.1 单元测试（`node --test`）

沿用 `test/plugin.test.mjs` 的 `makeHost`，通过 `services.goals` 注入假 goals 服务，用 `DSH_HANDOFF_STATE_DIR` 指向临时目录。新增 `test/takeover.test.mjs`：

1. takeover 暂停 active goal 后才 fork，结果为 `sourceStopped=true`、`phaseAfter=paused`。
2. pause 抛错 → 不 fork，错误透传。
3. fork 抛错 → 用 `paused.revision` resume，源 goal 回到 active。
4. resume 因轮次耗尽抛错 → 错误说明源仍 paused。
5. stale revision → 重新 get 后重试一次成功。
6. 没有 goals 服务 → 走 copy，`sourceStopped=false`。
7. 源 goal 不存在 → 不 pause，`sourceStopped=true`。
8. 链深 1→2 允许；预置 depth 20 后再交接也允许，返回 depth 21。
9. 重复交接（源 paused）被拒绝；用户 resume 后允许。
10. copy 不读 goals、不写状态文件。
11. `start_turn` 默认 true 时，`controller.prompt` 在源 `turn/end` 之后才被调用；显式 false 时不排。
12. 状态文件原子写与修剪：>1000 条只留最近 1000 条。

### 8.2 隔离 DSH_HOME

不碰正在运行的 `~/.dsh/profiles/desktop`：

1. `export DSH_HOME=$(mktemp -d /tmp/dsh-takeover-XXXX)`。
2. 复制一个最小 profile（或 `dsh --from-default-profile`），把本地仓库 link 进该 profile。
3. **必须用 web/desktop 类 profile**：handoff 的服务 guard 需要 `sessionController`、`workspaceRegistry`、`sessionPersistence` 三者同时存在，headless/acp/sdk profile 都不提供前两者，handoff 在那里不可执行（这是 profile 能力边界，不是 takeover 的 bug）。
4. 在该 home 里起 `dsh --profile <web> --no-open --port 0`，从 UI（agent-browser）或模型调用触发：先 create_goal，再 handoff_session(mode=takeover, start_turn=false)。
5. 断言：源会话出现 `goal/change` operation=pause 且 UI 显示「已暂停的目标」；后继会话存在且首条消息是交接简报；`$DSH_HOME/handoff/state.json` 有 `{from, at, rootId, depth}`；源会话 turn/end 后没有新的 goal round。
6. 凭据用进程环境变量 `DEEPSEEK_API_KEY`（拷 `.credentials.yaml` 到隔离 home 仍会报 `MISSING_CREDENTIAL`）；测试结束删除整个临时 home，不把凭据写进仓库。

已验证：`dsh` 读取 `DSH_HOME`，隔离 home 的 profile、会话与 state 都落在该目录下；测试结束删除整个临时 home。

## 9. 与 budget guard 的配合

- budget-guard 在 hard 阶段的 `ALLOWED_TOOLS` 已包含 `handoff_session`（`/Users/garin/.dsh/local-bundles/dsh-budget-guard/index.js` 附近）。
- hard 与 soft 文案已改成：自动交接用 `mode=takeover`，手动 fork 用 `mode=copy`。
- budget-guard 是本地 link bundle；2026-12-13 已改两行常量并通过 11/11 单测。两行常量的实际文本、隔离 e2e 证据、部署顺序与回滚见 [`budget-guard-integration.md`](budget-guard-integration.md)。必须先升级 handoff >= 0.8.0 再改文案，否则旧版 enum 会拒绝 `takeover`。

## 10. 发布与回归

1. `package.json` 从 0.7.4 升到 0.8.0（新模式 = minor）。
2. `npm publish`，然后把 desktop profile 的临时 `file:` 依赖换成 `@garinz/dsh-handoff@0.8.0`。
3. 回归：`npm test`；旧 copy/move 用例全绿；隔离 DSH_HOME 的 takeover 冒烟；在真实 profile 里手动跑一次 copy（确认完全没变）。
4. 发布前用 `git diff rollback/official-0.7.4..feat/takeover` 自审，确认默认路径没有行为变化。

## 11. 默认值确认（2026-12-13）

1. 模式名：用户明确确认用 `takeover`。
2. `takeover` 的 `start_turn` 默认 `true` 且延迟到源 turn/end：用户表示缺少上下文判断“默认 false”的含义，解释后未提出改动，按推荐值保留。
3. 链深不设限：用户明确要求不设上限。`depth` 仍随 `state.json` 记录并在返回值里展示，但不再触发拒绝；`DSH_HANDOFF_MAX_CHAIN_DEPTH` 已移除。

三项默认值已定。desktop profile 已临时安装 0.8.0，npm publish 仍需用户明确指令与本机 2FA。

## 12. 验证结果（2026-12-13）

- 单元测试：`npm test` → 76 tests / 74 pass / 0 fail / 2 cancelled（`test/visible-turn.test.mjs:125`、`:143` 为改动前既有；新增用例覆盖 foreign caller agent 重试、不可解析 agent、坏 state 拒绝覆盖、prune 保留祖先、链深超过旧上限仍允许）。
- 隔离 DSH_HOME（`/tmp/dsh-e2e.RitT53`，web profile `e2eweb`，插件 link 安装）真实 e2e：源会话 `session-67b8fa93` 创建 goal 后调用 `handoff_session(mode=takeover, history=summary, start_turn=false)`，返回 `mode=takeover, sourceStopped=true, sourceGoal={phaseBefore:"active", phaseAfter:"paused"}, chain={rootId:源会话, depth:1}`；子会话 `session-d4a2cd38` 创建且未被自动启动；`state.json` 键为子会话、`depth:1`；UI 显示「已暂停的目标」。
- 链深拒绝 e2e 属于已移除的旧行为（当时上限 20）：在 `state.json` 给探针会话预置 `depth: 20` 后调用 takeover 会被真实 host 拒绝。用户 2026-12-13 决定不设限后，上限与拒绝逻辑已删除；预置 depth 20 现在会允许并记录 depth 21，由 `test/takeover.test.mjs` 的「a takeover chain keeps growing past the old 20-level limit」覆盖（本次未重跑真实 host e2e）。
- 重复交接 e2e：对 goal 已 paused 且已有后继的源会话再次 takeover，返回 `Error: handoff: 源会话 session-67b8fa93-5329-45b9-9022-59fb3c68db55 已经 takeover 交接给 session-d4a2cd38-538c-48a4-9c5a-cee630f53d54，且它的 goal 仍是 paused。请在后继会话里继续；如果确实要从源会话再交接一次，先在源会话里 resume 这个 goal。`；两次拒绝都没有新增会话目录、没有写 `state.json`。
- 真实 host 暴露的 bug：`RESULT_SCHEMA.sourceGoal.type: ["object","null"]` 不被 `assertSupportedJsonSchema` 接受，插件在真实环境注册失败（`JsonSchemaError: … type must be a single type string`）。已改为单类型 `object`，无 goal 时省略该字段（提交 `188e9d9`）。
- 审查后修复（未发布）：延迟启动的 summary 简报先经 `openVisibleTurn` 持久化、turn/end 后只发内存 nudge；`GOAL_AGENT_NOT_LIVE` 通过 live agent 重试；无 goals 服务不写链；记录失败时错误说明后继已建；state 读失败拒绝覆盖、prune 保留最近边的祖先。
- 提交：`6282b98`（takeover 实现）、`188e9d9`（schema 修复）、`b395a9b`（审查后修复）、`87bd66e`（0.8.0）、`3fe7cf9`（默认值记录）；链深不设限随 `feat/takeover` 最新提交。
- budget guard 已改并用隔离 web profile 跑通自动 takeover（源 goal paused、子会话收到简报、`state.json` depth 1）；证据见 [`budget-guard-integration.md`](budget-guard-integration.md)。剩余：npm publish、打 tag、把 desktop 的临时 `file:` 依赖换成 0.8.0 版本依赖，按 [`release-plan.md`](release-plan.md) 执行。
