# 交接时指定新会话参数

> 版本：0.9.0 起。目标：让 handoff 成为跨模型、细粒度控制 token 成本的入口，而不是永远把源会话的模型带过去。

## 1. 问题

0.8.0 的 handoff 只能决定「历史带多少」（`history`）和「谁拥有工作」（`mode`），不能决定**新会话用什么模型、什么思考等级、什么 agent preset**。结果是：

- 源会话用推理模型跑完一大段工作后，无法把后续机械执行交给便宜的快模型；
- 想降低 token 成本，只能手工在新会话里改模型，交接本身不闭环；
- `sessionController.fork()` 的 child 初始模型取 `ctx.agentDefaultModel.currentSelection()`（`dsh-api-session-controller/src/commands.ts:301`），既不是源会话当前模型，也不是调用方想要的模型；
- `sessionController.selectModel()` 会在后台 `agentDefaultModel.saveSelection()`，用它改子会话会顺手改掉用户的默认模型。

因此需要在 handoff 里显式携带会话创建参数，并且只作用于新会话。

## 2. API

`handoff_session` 新增四个可选参数：

| 参数 | 类型 | 语义 |
| --- | --- | --- |
| `provider` | string | provider id。必须与 `model` 同时出现；单独给 `provider` 报错。 |
| `model` | string | 模型 id。省略 `provider` 时在所有 provider 中反查；唯一命中才使用。 |
| `reasoning_effort` | string | 思考等级。与 `model` 同用时一并校验；单独使用时保留子会话继承到的模型、只换 effort。 |
| `agent_preset` | string | 仅 `history: "summary"`；传给 `controller.create({ agentPreset })`。 |

它们与现有轴正交：

| 轴 | 取值 | 作用 |
| --- | --- | --- |
| `mode` | `copy` / `takeover` / `move` | 源会话的所有权 |
| `history` | `full` / `summary` | 新会话带多少历史 |
| 新参数 | provider/model/effort/preset | 新会话怎么跑 |

### 兼容矩阵

| 组合 | 结果 |
| --- | --- |
| `copy` + `full` + model/effort | 允许；fork 后把模型写到子会话 |
| `copy` + `summary` + model/effort/preset | 允许；`create` 带 preset，随后应用模型 |
| `takeover` + 任意 history + model/effort | 允许；先暂停源 goal，再创建并应用 |
| `takeover` + `summary` + preset | 允许 |
| `move` + 任一新参数 | 拒绝：move 迁移的是同一会话，没有「新会话」可配置 |
| `full` + `agent_preset` | 拒绝：fork 继承源会话 preset，DSH 没有改已存在会话 preset 的 API |
| `provider` 无 `model` | 拒绝 |

## 3. 解析与校验顺序

所有会失败的校验都发生在**暂停源 goal、创建新会话之前**：

1. 读取并 trim 四个参数；空字符串报错。
2. `mode=move` 或 `history=full` + `agent_preset` 直接拒绝。
3. `provider` 无 `model` 拒绝。
4. 只有 `model` 时，遍历 `ctx.llm.listProviders()` 与 `listModels(provider)`：
   - 0 个命中：报错「没有找到 model」；
   - 多个命中：报错并列出候选 provider，要求显式指定；
   - 恰好 1 个：作为本次的 provider。
5. 有 `model` 时调用 `ctx.llm.resolveCallConfig({provider, model, reasoningEffort?})` 校验模型与 effort 组合。
6. 进入原有流程：解析目标工作区 →（takeover）暂停源 goal → 创建新会话。
7. 新会话创建后、写简报/开第一轮之前：
   - 通过 `ctx.agents.get(childId)` 找到子 agent（最多等 1 秒）；
   - effort-only 时取子 agent `model.current()` 的 provider/model 作为基底；
   - 再次 `resolveCallConfig` 校验最终 selection；
   - `agent.model.select(selection)` 写入子会话。

注意：`full` 的 fork 初始模型是用户的默认模型，不是源会话当前模型；effort-only 因此读取**子会话实际继承到的** selection，而不是源会话的。

## 4. 为什么不用 `sessionController.selectModel`

`SessionController.selectModel`（`dsh-api-session-controller/src/index.ts:248-251` → `commands.ts:165-194`）除了校验和 `agent.model.select()`，还会在后台调用 `agentDefaultModel.saveSelection(selected)`，把这次选择保存成用户的默认模型。handoff 是「给这一个新会话换模型」，不是「改用户偏好」，所以插件自己完成校验 + `agent.model.select()`。

## 5. 失败语义

| 失败点 | 源 goal | 新会话 | 结果 |
| --- | --- | --- | --- |
| 参数校验/模型反查/`resolveCallConfig` 失败 | 未动 | 未创建 | 直接报错，无副作用 |
| 目标工作区解析失败 | 未动 | 未创建 | 直接报错 |
| takeover 暂停失败 | 未动 | 未创建 | 直接报错 |
| `create`/`fork` 失败 | takeover 已暂停 → 用 pause 返回的 revision 恢复 | 未创建 | 报错并说明恢复结果 |
| 新会话已创建，模型应用失败 | takeover 保持 paused | 已创建 | 报错给出新会话 id；不 resume，避免两个 writer 并行 |
| 新会话已创建，写简报/启动失败 | takeover 保持 paused | 已创建 | 同上 |

## 6. 返回字段

```json
{
  "model": { "provider": "deepseek", "model": "deepseek-chat", "reasoningEffort": "high" },
  "agentPreset": "reviewer"
}
```

- `model` 只在显式指定了 provider/model/effort 时出现，值是**实际写入子会话**的 selection。
- `agentPreset` 只在 `history=summary` 且显式传了 preset 时出现。
- `RESULT_SCHEMA` 对应增加 `model`（要求 provider/model）与 `agentPreset`，均为可选。

## 7. 边界

- `agent_preset` 只能影响新建的 summary 会话；DSH 的 `agentPresets` 服务没有给已存在会话换 preset 的 API，所以 full fork 不能改。
- 模型 id 是否可用依赖当前 profile 的 provider 配置；`resolveCallConfig` 报的错（如 `UNSUPPORTED_REASONING_EFFORT`）会原样上抛。
- 子 agent 尚未挂载时最多等 1 秒；仍找不到就报错并保留新会话，不静默失败。
- 这些参数不改变权限模式、工作区、沙箱，也不改变源会话的模型。

## 8. 验证

- `node --test test/takeover.test.mjs`：27/27，覆盖显式 provider+model+effort、model 反查唯一 provider、歧义拒绝、无效 effort 预校验、effort-only、summary preset、full+preset 拒绝、move 拒绝、新会话模型切换失败时源保持 paused。
- `node --test test/visible-turn.test.mjs`：5/5，覆盖空决策不被外层监听器改写、两次 flush（入队简报 + 回合关闭）、外来会话透传、超时上报、prompt 被拒后释放监听器。
- 全量 `npm test`：86 tests / 86 pass / 0 fail / 0 cancelled。相对 0.8.0 的两处变化：新增 `start_turn=false` 防改写回归用例（模拟真实 host 里先注册、会 `await next()` 后追加消息的监听器）；修掉 `lib/visible-turn.js` 中从不清理的 `unref` 超时计时器，原先被取消的两个用例现在正常通过。
- 隔离 `DSH_HOME` 的真实 host 冒烟已通过（0.9.0 prepend 版，`DSH_HOME=/tmp/dsh-opts-e2e.Js8au9`，web 服务 `http://127.0.0.1:55995`）。源会话带 active goal，由模型调用 `handoff_session(mode=takeover, history=summary, start_turn=false, provider=deepseek-official, model=deepseek-flash, reasoning_effort=max, agent_preset=standard)`，返回 `turnStarted=false`、`briefAttached=true`、`sourceStopped=true`，goal 从 active 变为 paused，新会话为 `session-95e07a01-8055-416e-bd2b-ed09b4015a31`（cwd `/private/tmp/dsh-opts-e2e.Js8au9`），模型选择记录为 deepseek-flash / max。
- 该子会话的 `session.v4.jsonl.zstd` 事件序列：seq6 `turn/start`（turn 1）→ seq7 取出简报（`next-turn` splice/drop）→ seq8 把简报挂到 `next-step` → seq9 `turn/end`（reason `completed`），turn 1 仅持续约 15ms；没有 `step/start`，也没有任何 `chunk` / `reasoning` / `tool/call` 事件，说明没有发生模型调用。对照 bug 现场（0.8.x 子会话 `session-d246a1d5-74a7-4ea7-b8a8-7ecdc5f47934`）有 35 次 `tool/call`、160 个 `chunk`、3 段 `reasoning`，真实执行了首个回合。
- 2026-12-13 13:08 已把同一 tarball 装进 desktop profile（`file:/Users/garin/.dsh/local-bundles/garinz-dsh-handoff-0.9.0.tgz`）；当前桌面进程（pid 45088，13:02 启动）仍加载 0.8.0，重启后生效。