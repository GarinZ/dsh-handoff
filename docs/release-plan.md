# 发布方案：@garinz/dsh-handoff 0.8.0

takeover 是向后兼容的新模式：默认仍是 `copy`，`move` 与 `history` 语义不变。按 semver 发布 **0.8.0**（minor）。

## 发布前必须满足

- 默认值已确认：模式名 `takeover`；`start_turn` 默认 `true` 且延迟到源 turn/end；链深不设限（用户 2026-12-13 明确要求）。发布执行仍等用户明确指令。
- `cd /Users/garin/Project/llm/dsh-handoff && npm test` 全绿；当前基线 76 tests / 74 pass / 2 cancelled（`test/visible-turn.test.mjs:125`、`:143` 为改动前既有）。
- 隔离 DSH_HOME 的 web profile e2e 已通过：源 goal active→paused、`sourceStopped: true`、子会话创建、`state.json` depth 1。
- budget guard 已把 soft/root-hard 文案指向 takeover，guard 单测 11/11；隔离 web profile 的自动交接 e2e 已触发真实 takeover（见 `docs/budget-guard-integration.md`）。
- README、`docs/takeover-design.md`、`docs/budget-guard-integration.md` 与代码一致。

## 分支与版本

- 当前分支 `feat/takeover`，已含审查后修复与 `chore(release): 0.8.0`；基线 `master` = `7a21a77`（origin/master）。
- 版本已从 `0.7.4` 升到 `0.8.0`；待打 tag `v0.8.0`。
- 已用 `npm pack` 验证发布物：16 个文件，含 `lib/takeover.js` 与 `lib/handoff-state.js`；0.8.0 tarball 安装进隔离 web profile 后能正常启动。
- 2026-12-13 11:44 本机 desktop profile 已从该 tarball 临时安装 0.8.0（`file:/Users/garin/.dsh/local-bundles/garinz-dsh-handoff-0.8.0.tgz`），用于让已改的 guard 文案在重启后自洽；npm 发布后应替换为版本依赖。

## 步骤

1. 代码冻结：确认没有未提交改动（`git status --short` 为空）。
2. `npm test`，记录通过数。
3. （已完成）`package.json` 的 `version` 为 `0.8.0`，随 `chore(release): 0.8.0` 提交。
4. `git merge --no-ff feat/takeover` 进 `master`，`git push origin master`，`git tag v0.8.0 && git push origin v0.8.0`。
5. `npm publish --access public`（需要用户本机 2FA/登录，不由 Agent 代做）。
6. **先在隔离 home 升级并验证**：
   ```bash
   DSH_HOME=$T dsh plugin --profile e2eweb add @garinz/dsh-handoff@0.8.0
   ```
   起 web profile，确认插件激活无 `JsonSchemaError`，跑一次 copy 与一次 takeover 探针。
7. 升级桌面 profile（用户确认后）：
   ```bash
   dsh plugin --profile desktop add @garinz/dsh-handoff@0.8.0
   ```
   重启 DSH（插件 bundle 变更需要重启，客户端 UI 热更不适用于 Host 端工具 schema）。
8. 升级后 smoke：`/handoff` 的 copy 路径不变；在 scratch 工作区让 Agent 调 `handoff_session(mode: "takeover", history: "summary", start_turn: false)`，确认源侧「已暂停的目标」、`state.json`、子会话存在；在源 goal 仍 paused 时再调一次 takeover，确认「重复交接」提示指向原后继；resume 源 goal 后再调一次 takeover，确认按新链允许并暂停源 goal。

## 回归清单

| 用例 | 期望 |
| --- | --- |
| copy + full | 源 goal 不动，子会话继承完整历史 |
| copy + summary | 源 goal 不动，子会话只有简报 |
| move + full | 行为与 0.7.4 一致，返回 `queued: true` |
| takeover + summary | 源 goal paused，子会话创建，`state.json` depth+1 |
| takeover + start_turn=false | 源 goal paused，子会话不被自动启动 |
| takeover 无 goal | 不 pause，`sourceStopped:true`，note 说明没有可暂停的 goal |
| takeover 无 goals 服务 | 降级 copy 并说明 |
| 链深超过旧上限 20 | 允许，记录实际 depth |
| 重复交接（源仍 paused） | 拒绝并给出原后继 id |
| resume 源 goal 后再 takeover | 允许，按新链记录并再次暂停源 goal |
| pause 失败 | 不创建会话，无副作用 |
| 创建失败 | 源 goal 恢复 active（用 pause 返回的 revision） |
| 记录链深失败 | 源保持 paused，不 resume，错误给出后继 id |

## 已知限制（发布说明里要写）

- `takeover` 需要 profile 提供 `goals` 服务；headless/acp/sdk 类 profile 会降级为 copy（这些环境也没有 handoff 所需的 sessionController/workspaceRegistry，handoff 本身不可用）。
- 延迟启动的 `pendingStarts` 是进程内状态：如果交接后、源 `turn/end` 之前 DSH 重启，子会话不会被自动启动（简报仍在，可手动发一条消息）。
- `state.json` 只做链深与去重依据，不是租约；不阻止用户手动 resume 源 goal 后再次交接（此时按新一轮处理）。
- 交接链深度不设上限；`state.json` 与返回值仍记录 depth 供观察和去重。

## 回滚

```bash
dsh plugin --profile desktop add @garinz/dsh-handoff@0.7.4
```
重启后即回到官方行为；`~/.dsh/handoff/state.json` 可保留或删除，不影响旧版。