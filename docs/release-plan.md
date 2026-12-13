# 发布方案：@garinz/dsh-handoff 0.9.0

0.9.0 在 0.8.0 的 takeover 之上增加「交接时指定后继会话模型」与 `start_turn=false` 静默启动修复。默认行为不变，按 semver 发布 **0.9.0**（minor）。

> **2026-12-13 实际发布**：npm `@garinz/dsh-handoff@0.9.0` 已发布并可见（`npm publish --access public`，web 2FA；npm 先返回 HTTP 202，约 3 分钟后 registry 返回 200）。发布物来自提交 `1cd3e63`；tag `v0.9.0` 仍指向 `8a16645`（代码相同，README 差一个安装说明提交），release <https://github.com/GarinZ/dsh-handoff/releases/tag/v0.9.0>。安装首选 `dsh plugin --profile <profile> add @garinz/dsh-handoff@0.9.0`；GitHub tag 保留为备选。

## npm 发布记录

- 2026-12-13 14:52 CST：`npm publish --access public`，web 2FA 授权；npm 返回 `+ @garinz/dsh-handoff@0.9.0`（HTTP 202，扫描/传播中）。
- 14:54 CST：registry `0.9.0` 可见（HTTP 200）；tarball shasum `13d2c833f771ead871752d09af74de3be19f651e`，integrity `sha512-Yq/nvTVeFDg167r2SQNhPc48Led+udt2VpDGSBilz+Dam9AfH8zJdb1bVNyXz/uCODTXncvJAO4BLXPdhz+vLg==`。
- 14:55 CST：desktop profile 从 GitHub tag 切到 npm `0.9.0`；`package.json` 精确 `0.9.0`，`node_modules` 0.9.0，lockfile 为 npm integrity；guard 仍是 GitHub `v1.3.0`。

## 发布前必须满足

- 0.8.0 的默认值已确认：模式名 `takeover`；`start_turn` 默认 `true` 且延迟到源 turn/end；链深不设限（用户 2026-12-13 明确要求）。
- 0.9.0 的新参数边界已定：`provider` / `model` / `reasoning_effort` / `agent_preset` 只作用于新建会话；`move` 拒绝；`history=full` 拒绝 `agent_preset`；只给 `model` 时反查唯一 provider；不改用户默认模型。
- `cd /Users/garin/Project/llm/dsh-handoff && npm test` 全绿；当前基线 **86 tests / 86 pass / 0 fail / 0 cancelled**（0.9.0 修掉了原先 `test/visible-turn.test.mjs:125`、`:143` 两个 cancelled）。
- 隔离 DSH_HOME 的 web profile e2e 已通过：takeover 暂停源 goal，子会话按 `deepseek-flash` / `reasoning_effort=max` / `agent_preset=standard` 创建；`start_turn=false` 只产生一个约 15ms 的空 turn，没有模型调用（见 `docs/handoff-session-options.md` §8）。
- budget guard 已改为感知式：运行时读取 handoff 的 schema 并动态列出参数，不再硬编码 `takeover`；guard 单测 13/13。
- README、`docs/takeover-design.md`、`docs/budget-guard-integration.md`、`docs/handoff-session-options.md` 与代码一致。

## 分支与版本

- 当前分支 `feat/takeover`，HEAD `1cd3e63`（`docs: recommend npm as the primary install channel`）；`master` 已包含 `1cd3e63`（合并后推送）。
- `package.json` 版本 `0.9.0`；tag `v0.9.0` 已存在（`8a16645`）。
- `npm pack` 发布物：16 个文件，含 `lib/takeover.js`、`lib/handoff-state.js`、`lib/visible-turn.js`；`docs/` 不进入 npm 包。
- 本机 desktop profile 已于 2026-12-13 14:55 切到 npm `@garinz/dsh-handoff@0.9.0`（`package.json` 精确 `0.9.0`；`node_modules` 0.9.0；lockfile 为 npm integrity）；guard 仍是 GitHub `v1.3.0`。当前运行的桌面进程早于本次变更，**重启后生效**。

## 步骤

1. 代码冻结：`git status --short` 为空。
2. `npm test`，记录通过数。
3. 确认 `package.json` 的 `version` 为 `0.9.0`。
4. `git merge --no-ff feat/takeover` 进 `master`，`git push origin master`，`git tag v0.9.0 && git push origin v0.9.0`。
5. ✅ `npm publish --access public`（用户本机 web 2FA 授权）；registry 已可见 0.9.0。
6. ✅ 隔离 home 升级并验证：`DSH_HOME=$T dsh plugin --profile e2eweb add @garinz/dsh-handoff@0.9.0`；web profile 无 `JsonSchemaError`，copy/takeover 探针通过，`start_turn=false` 不调用模型。
7. ✅ 升级桌面 profile：
   ```bash
   dsh plugin --profile desktop add @garinz/dsh-handoff@0.9.0
   ```
   当前进程需重启（Host 端工具 schema 与插件 bundle 变更需要重启，客户端 UI 热更不适用）。
8. ⏳ 重启后 smoke：copy 路径不变；takeover + `history=summary` + `provider/model/reasoning_effort` 能建出指定模型的子会话；`start_turn=false` 不再启动完整回合；源 goal 仍 paused 时重复 takeover 会指回原后继；resume 后再 takeover 允许并再次暂停。

## 回归清单

| 用例 | 期望 |
| --- | --- |
| copy + full | 源 goal 不动，子会话继承完整历史 |
| copy + summary | 源 goal 不动，子会话只有简报 |
| copy + model/effort | 新会话按指定模型创建，源 goal 不动 |
| copy + summary + agent_preset | `create` 带 preset，返回 `agentPreset` |
| move + full | 行为与 0.7.4 一致，返回 `queued: true` |
| move + 模型参数 | 在创建前拒绝 |
| full + agent_preset | 在 fork 前拒绝并说明 preset 继承源会话 |
| model 无 provider 且唯一 | 反查 provider 并应用 |
| model 无 provider 且歧义 | 拒绝并列出候选 provider |
| 无效 model/effort | `resolveCallConfig` 在创建前拒绝 |
| takeover + summary + 模型参数 | 源 goal paused，子会话创建并应用模型 |
| takeover + start_turn=false | 源 goal paused，子会话只有一个空 turn，无模型调用 |
| takeover 无 goal | 不 pause，`sourceStopped:true`，note 说明没有可暂停的 goal |
| takeover 无 goals 服务 | 降级 copy 并说明 |
| 链深超过旧上限 20 | 允许，记录实际 depth |
| 重复交接（源仍 paused） | 拒绝并给出原后继 id |
| resume 源 goal 后再 takeover | 允许，按新链记录并再次暂停源 goal |
| pause 失败 | 不创建会话，无副作用 |
| 创建失败 | 源 goal 恢复 active（用 pause 返回的 revision） |
| 记录链深失败 | 源保持 paused，不 resume，错误给出后继 id |
| 子会话已建但模型应用失败 | 子会话保留，源保持 paused，错误给出子会话 id |

## 已知限制（发布说明里要写）

- `takeover` 需要 profile 提供 `goals` 服务；headless/acp/sdk 类 profile 会降级为 copy（这些环境也没有 handoff 所需的 sessionController/workspaceRegistry，handoff 本身不可用）。
- 延迟启动的 `pendingStarts` 是进程内状态：如果交接后、源 `turn/end` 之前 DSH 重启，子会话不会被自动启动（简报仍在，可手动发一条消息）。
- `state.json` 只做链深与去重依据，不是租约；不阻止用户手动 resume 源 goal 后再次交接（此时按新一轮处理）。
- 交接链深度不设上限；`state.json` 与返回值仍记录 depth 供观察和去重。
- `agent_preset` 只对 `history=summary` 生效；full fork 继承源会话 preset，DSH 没有给已存在会话换 preset 的 API。
- 模型参数依赖当前 profile 的 provider 配置；`resolveCallConfig` 的报错会原样上抛。

## 回滚

```bash
dsh plugin --profile desktop add @garinz/dsh-handoff@0.8.0
```
重启后回到 0.8.0（takeover 仍在，但没有模型参数与静默启动修复）；再退可回到 `0.7.4`。`~/.dsh/handoff/state.json` 可保留或删除，不影响旧版。