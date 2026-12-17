# dsh-agy-native

面向 DeepSeek Harness（DSH）0.3 契约的多智能体编排插件。它把「蜂群协作、黑板流水线、专家分诊、规划/执行双模型」做成按会话启用的命令，并带一个可自动打开的 **Swarm** 右侧栏面板。

> 版本 `2.1.0`。适配并核对过 `dsh 0.3.0-rc.2` 的实际导出与 `defineTool` 参数契约；旧版 `0.2.x` 的 `defineTool` 形状不同，不保证兼容。

## 能力一览

| 命令 | 用途 | 主要工具 |
|---|---|---|
| `/swarm <任务>`、`/swarm on` | 协调者 + 多个子代理共享消息板；支持频道、点名唤醒、等待、只读游标、叙述者（narrator）和 Git 隔离工作区 | `swarm`、`post_message`、`read_board`、`swarm_wait`（仅启用后挂载） |
| `/teamwork [skip-interview] <任务>` | 以 Markdown 黑板为中心的流水线：唯一写者 updater、受限 lane 的 follower、独立 verifier、阶段切换 | `teamwork` |
| `/boost <任务>` | 按任务复杂度在 Solo 与 Delegation 之间选择；需要时派 DeepCoder / DeepInvestigator，并保留同一会话的 `followup` | `boost` |
| `/orchestrator on <plannerModel> <executorModel>` | 同一回合内的 Planner / Executor 分工：规划阶段只读、切模型、自动复核与回退 | `orchestrator_handoff_to_executor`、`orchestrator_request_replan`（仅启用后挂载） |
| `/persistent <任务>`、`/persistent on` | **协议级「持续模式」**（参考 Codex Persistent 的同一 turn 工作方式）：任务存盘、可中断等待、检查点、完成握手；不是宿主推理档位，也不是后台定时服务 | `persistent_sleep`、`persistent_checkpoint`、`persistent_finish`（仅启用后挂载） |
| `/grill-me`、`/btw`、`/plan-agy`、`/verify`、`/tdd`、`/code-review` | 纯提示词工作流，不额外占工具位；`/plan-agy` 避开 DSH 内置的 `/plan` | — |
| `/learn ...`、`/run-workflow ...` | 学习笔记写入；批处理工作流（可命名、限并发、超时、取消）。首次使用时才挂载工具，若接管失败会回滚 | `learn`、`run_workflow` |

模型路由写 `provider/model`，例如 `/boost model DeepCoder deepseek/deepseek-chat`；`/orchestrator models` 可查看当前可用路由。

## 关键行为

### 按会话隔离，空闲零占用

- 插件启动时只注册命令、面板路由与轻量的被动状态钩子；**不会**给所有会话预先塞入工具或系统提示词。
- 在一个会话执行 `/swarm on` 只会为这个「根会话」打开能力和提示词；另一个会话仍保持关闭。`/teamwork off`、`/boost off`、`/orchestrator off`、`/persistent off` 只关当前根会话，不卸载全局工具，避免切换标签把其他会话正在用的能力撤掉。
- `swarm`、`teamwork`、`boost` 的管理动作只允许根协调者调用；子代理只能使用给它们开放的消息板/唤醒等工具。

### `/swarm`：消息板驱动的蜂群

```text
/swarm on
/swarm <任务>              # 开启并给协调者一个初始任务（会给协调者发引导消息）
/swarm status
/swarm board 30
/swarm off                 # 停止本会话的子代理，清理可安全删除的工作区
```

协调者用 `swarm` 工具管理成员：`add`（派生 worker）、`followup`（续跑同一 worker）、`kill`、`channel`（创建/列频道）、`cleanup`（清理已停止成员的工作区）等；成员用 `post_message`、`read_board`、`swarm_wait` 协作。`read_board` 支持 `since` / `limit` 游标读取，`wait` 会阻塞到被点名、有新消息或超时。看板保存在 `~/.dsh/swarm/<root>/`（`board.jsonl`、`members.json` 和可选视图文件）。

- **工作区模式**：`inherit` 沿用协调者当前工作区；`share` 在 `.agents/worktrees/` 建独立（detached）工作树；`branch` 建带命名的分支工作树。`narrator` 的提示词与工具限制为只读观察，不参与改代码或发帖；它不是操作系统级沙箱。
- **清理安全**：关闭或清理前先停止该成员；有未提交改动（含未跟踪文件）、有新增提交或停止失败的，**保留工作区并如实报告**，绝不 `git worktree remove --force` 或 `rm -rf`。命名分支不会被删除。
- **持久化与恢复**：成员、频道、阅读游标等按根会话落盘，损坏文件会先备份并给出警告；重载不自动重派旧成员。每次显式启用都会递增一个界面打开请求编号，让面板在关闭后再次 `/swarm on` 时能重新打开。
- **唤醒**：点名/频道/状态变化会唤醒对应子代理，同一消息去重、限速，失败会写回可读报告，不会静默吞掉。`/swarm <任务>`、`/teamwork <任务>` 以及提示词类斜杠命令发给根协调者的唤醒使用 DSH 的**真实用户消息来源**（与内置 `/plan` 一致），避免被模型当作可忽略的后台通知；子代理回报和自动复核仍使用内部通知。

### `/teamwork`：可恢复的黑板流水线

```text
/teamwork <任务>
/teamwork skip-interview <任务>
/teamwork status
/teamwork stage review
/teamwork off
```

随后用 `teamwork` 工具推进：`init`、`interviewer`、`updater`、`add`、`verify`、`followup`、`stage`、`kill`、`status`。

- 黑板文件在工作区根目录（`.swarm_blackboard_<task>.md`，阶段版 `.swarm_blackboard_<stage>_<task>.md`），不会覆盖已有阶段黑板。
- 同时只允许一个正在工作的 `updater`；新成员需要明确 `brief`（`add` 可回退到总任务），`lane` 必须是工作区内相对路径，越界路径直接拒绝。
- 成员、阶段、任务和开关状态持久化在 `~/.dsh/agy-native/teamwork/`；`off` 只是关闭本根会话，重启插件后按已保存状态恢复。
- `kill` / `followup` 通过宿主中止或续跑同一子会话；停止失败时成员保持活动状态并在回执里说明。

### `/boost`：按需专家

```text
/boost on
/boost <任务>
/boost status
/boost model DeepCoder provider/model
/boost model DeepInvestigator provider/model
/boost off
```

`boost` 工具支持 `dispatch`、`followup`、`status`、`kill`。默认先判断任务是否真的需要分工，避免为了「多代理」而多代理；专家沿用同一工作区，`followup` 保留同一会话上下文以便继续追打。状态存在 `~/.dsh/agy-native/boost/`。

### `/orchestrator`：规划与执行分离

```text
/orchestrator models
/orchestrator on <plannerProvider/model> <executorProvider/model>
/orchestrator status
/orchestrator phase planning|executing|reviewing
/orchestrator config auto-review on|off
/orchestrator config friction <1-10>
/orchestrator off
```

进入规划阶段后，对写工具的调用会被硬门控，Planner 只能产出计划；交接给 Executor 通过 `orchestrator_handoff_to_executor`，遇到阻塞可 `orchestrator_request_replan`。执行后按策略自动复核，摩擦次数达到阈值会退回规划。模型切换走宿主的 `agent.model.select()`，不依赖外部代理。状态存在 `~/.dsh/agy-native/orchestrator/`。

### `/persistent`：在同一回合里持续推进

```text
/persistent <任务>          # 开启持续模式、存下任务并把任务以真实用户消息交给当前会话
/persistent on [<任务>]     # 同义；不带任务只开模式，不主动交办
/persistent status
/persistent renew           # 正在进行中的任务把截止时间从当前时刻再延 24 小时
/persistent off             # 关闭本会话的持续模式，并中断正在进行的等待
```

这里的「持续」是**协议层模拟 Codex Persistent mode**，不是 DSH 的宿主推理档位，也不改变模型选择里的 reasoning effort。它解决的是「长任务里模型需要等一会儿再继续，却过早收尾」：

- 开启一轮任务后，状态按根会话存到 `~/.dsh/agy-native/persistent/`，默认预算 24 小时（`/persistent renew` 可再延 24 小时）；提示词会要求模型主动推进，只有真的需要等外部状态时才等待，醒来先核对真实情况。
- `persistent_sleep({seconds, reason})` 会阻塞在当前回合（1 秒到 12 小时），到点把控制权交回模型继续工作；若等待会超过本轮剩余预算，则提前在预算处唤醒并明确提示收尾。`/persistent off`、插件卸载或调用被取消时会中断等待。
- `persistent_checkpoint({next_step, note})` 把「下一步打算做什么」写进状态文件（保留最近 20 条），便于查看进度；`persistent_finish({summary})` 表示本轮任务真的完成，模式保持开启，但状态转为 `completed`，模型随后给用户最终答复。下一轮再 `/persistent <任务>` 会开新的 run。
- **边界（和 Codex 一样）**：它只让当前会话的当前回合持续工作，不是永久记忆、不是定时任务、也不会新建会话。主机睡眠时计时变慢，DSH 进程退出或重启时正在进行的等待会消失；虽然模式开关会从状态文件恢复，但**不会自动续跑**之前未完成的任务。需要跨回合/重启自动续跑时，应使用 DSH 自带的目标（goal）或定时任务。

### `/learn` 与 `/run-workflow`

- `/learn` 只允许把相对路径写入配置的学习根目录（默认工作区，可用环境变量 `DSH_AGY_LEARN_ROOTS` 追加），会防护 `..`、绝对路径、Windows 保留名、ADS/UNC、符号链接/联接点；保留 UTF-8 BOM/CRLF，先备份再原子写并读回校验。笔记写入是持久变更，输出会包含路径和备份位置。
- `/run-workflow` 支持 `start`、`status`、`cancel`、`help`；可给批次命名、限制并发（1–8，默认 4）、单条与整体超时、条目上限。每个条目有独立取消信号；只有明确 `completed` 才记完成，超时/取消保留为失败或未知，不会编造成功句柄。工作流状态在本插件进程内维护，**不跨重启恢复**。

## Swarm 右侧栏面板

`client.js` 注册 DSH 右侧栏的 **Swarm** 标签；`src/board-route.js` 向宿主 `connection.fetch` 注册精确路径（不使用宽泛通配），并提供静态资源。原生 Antigravity 看板资源保留在 `sidecar/`，包含 Overview、Board、Members、Hive/Mentions 图、时间回放、GIF 导出和 Raw 数据视图。

- 只有当前页签处于可见状态且拿到了宿主确认的会话 id 才轮询；切到后台会暂停。主题变量跟随 DSH 深/浅色切换。
- 面板只在当前会话确实是协调者、且该会话显式执行过 `/swarm` 打开请求时自动展开；每个请求编号只认领一次，关闭面板后可再次通过命令打开。
- 图像端点只放行叙述者视图列出的 `file` 动作和 worker 在消息板里贴出的 `screenshot:` 截图，解析真实路径后限制在 swarm 目录/成员工作区内；越界、符号链接跳出、非图片或超大文件均拒绝。
- 所有自行注册的路由在插件卸载时撤销。与上游原生前端相比，未逐项保证视觉像素一致；本插件保证的是功能部件、数据和交互可用。

## 八主题面板（eight-themes）

在蜂群面板点「切换角色」，可以切换 Claude、GPT、Gemini、豆包、DeepSeek、Kimi、GLM、MiniMax 的配色、徽记和消息动效；不切换模型或会话。只有 DeepSeek 的传输主题是白米饭。动效来自实际的定向消息，支持回放和减少动态效果设置。

这个分支内置八角色立绘。立绘是为插件重新生成的非官方形象，参考来源见 [ASSET-NOTICES.md](ASSET-NOTICES.md)。可用 `node sidecar/pack-cast.mjs path/to/atlas.webp` 在本地导入自己有权使用的静态 4×2 WebP（每格 3:4，顺序同上）。本仓库的 MIT 不授予第三方素材的使用或分发权。

## 安装与加载

1. 下载或克隆源码，在本地保留完整的 `dsh-agy-native/` 目录。此项目依赖 DeepSeek Harness (DSH) 宿主，不是独立 CLI，也不会在安装后自动启动子代理。
2. 在 DSH 插件面板选择本地 bundle 目录，或使用宿主 `plugin_manager` 的 `install_bundle`。确认宿主版本及插件权限后重新加载 bundle。
3. 在一个临时会话中运行 `/swarm on`，随后执行 `/swarm status` 核对状态。退出时用 `/swarm off`；需要独立工作区时优先用受控工作树，不在生产仓库里直接试跑。

不需要把模型 API 密钥写进本仓库；使用宿主已有的模型配置。子代理运行、工具权限、额度和费用由宿主及模型提供商决定。仅修改源码不会更新已经运行的旧插件实例。

## 开发与测试

```sh
cd dsh-agy-native
node --check index.js
npm test
```

测试使用 Node 内置测试器，不联网、不调用真实模型；宿主接口由可注入的替身按 `dsh 0.3.0-rc.2` 的导出签名构造。覆盖：蜂群并发发帖/游标/频道/唤醒限速/跨根隔离/持久化/安全清理、teamwork 唯一写者与 lane、boost 分流与 followup、orchestrator 阶段门控、persistent 模式状态/等待/中断/检查点/完成、命令注册与学习/工作流回滚、面板路由与前端逻辑、以及各模块的集成生命周期。真实模型调用与真实子代理运行仍依赖宿主提供的模型和 `subagents` 服务。


## 自动化助手使用说明

[SKILL.md](SKILL.md) 描述怎样帮助用户选择 DSH 插件模式和核对运行结果。它不替代 DSH 插件，也不让其他宿主自动获得这些斜杠命令。

## 许可证

本项目原创部分按 [MIT License](LICENSE) 提供。第三方素材若有独立许可或署名要求，仍以其原有条款为准。
