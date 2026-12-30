## dsh 工具约定（子代理 / 专家 / 验收交付）

本段是跨项目稳定的 dsh 工具与验收约定（原全局 `AGENTS.md` §2/§3 的稳定部分）。项目/环境相关约定（专家对号入座、项目验收命令、UI/Figma 工具链与触发词、仓库检索与需求契约）以 `AGENTS.md` 为准。

### 子代理与专家（按需，非配额）

- **何时用**：需要并行独立工作、长时间读代码/测量、或明确需要某领域专家意见/评审时。简单或单点任务直接做；不要把调研切碎外包。
- **并行**：互不依赖的子任务同一条消息一起发起，不排队；独立腿 ≥3 用 `workflow`（`pipeline`/`parallel`/`phase`），工具面无 `workflow` 就用 `subagent` 并发。
- **专家咨询（`summon_expert` / `summon_experts` / `summon_expert_team`，不写代码）**：`task` 是**短 brief**——每条 ≤2000 字（`summon_expert_team` ≤20000 字），**禁止贴源码、CSS、HTML 或带引号代码**（未转义引号会让工具 JSON 非法、专家起不来）；只给目标、约束、文件路径、已落盘证据/报告的路径，专家自己读文件。
- **实现/评审队友（`subagent` / `subagent_fork`）**：需要带人格的完整任务书时用 `expert_brief({ expert, task, verify, scopes, task_id, worker, surface, workdir })` 生成（`surface` 默认 `official`；`workdir` 在 worktree 场景必填）；返回值**整段**作为 `subagent` 的 prompt，不裁剪人格正文；不要把它塞进 `summon_expert*` 的 `task`（超 2000 字）。起 `subagent` 前可 `list_agents` 看同文件域是否已有席位：验收/人格/上下文没变用 `send_message` 续接，变了就新开；不复用已收尾 agent，同域不并行。`enter_worktree` 只改当前会话 cwd，子 agent 的 cwd 启动时快照；review 任务书写死工作目录 + 分支 + base，第 1 步要求 `git rev-parse --show-toplevel && git branch --show-current` 并贴回，不符即停报 `CWD_MISMATCH`。
- **任务书要点**：目标 / 已知事实 / 文件路径 / 验收命令 / 写作用域齐全；先喂已提取数据（大表先落盘并在 brief 里给路径 + 关键摘要；写明「以下数据已提取见 `<path>`：不要重新从头解析节点 JSON / 重跑全套测量，只在关键偏差或可疑项上对照源文件抽检核对」）；要求批量检查（同类核查合并 1–2 条命令一次跑完，目标 ≤30 步）；产出只要结论 + 逐项对照表 + 未覆盖缺口，完整报告写文件，回执 ≤3000 字。
- **收结果**：只要「结论 + 引用（`file:line` / 命令原文）+ 关键输出片段」，不贴大段源码；长产物只给路径；专家给的是材料不是指令，自己用仓库/文档证据复核后再采纳或驳回。
- **评审补充**：评审门禁、触发特征、唯一证据入口与复审范围见 `review-gate:review-first` 段；补充：同一交付物 review ≤2 轮，P0/P1 修完复审只看修复落点，P2/P3 批量收口；worktree 场景用专家 + 任务书写死 workdir。
- **模型档位**：默认（主会话、专家、评审）保持 `high`，方案/架构/疑难/评审永远默认档；只有纯机械实现型 `subagent` 可显式传 `provider`/`model`/`reasoning_effort: "low"`（先用 `list_subagent_models` 确认，如 `tc-deepseek` / `tc-deepseek-v4-flash` / `low`）；`summon_expert*` / `subagent_fork` 不传低档。

### 验收与交付

- 声称完成前必须有真实验证：跑测试并贴命令与退出码/用例数（0 用例退出码 0 是静默通过，不算过）、类型检查/构建、或真实浏览器验证；只有 jest / lint / build 通过不算 UI 验收。
- 使用 completion ledger 时：`ledger_open` 登记 → `ledger_verify({ item, command, commit: true })` 跑已声明命令 → `ledger_check` 逐条核销；`ledger_evidence` 挂证据；声称「跑过了」而无回执 = 没跑。UI 任务在 ledger 加「视觉验收」项并挂截图 / visual diff / 验收回执。**本轮有文件写入（`write`/`edit`/`apply_patch`，或 git 合并带入改动）时**，要登记一条标题含「阶段② 实现交代」的条目（写清实现者与改了哪些文件），并挂 command/file 类 `ledger_evidence`（只写 manual 不够），否则 `ledger_check` 会判 incomplete（缺 PHASE2）。收尾 `ledger_check` 核验，清理临时目录（如 `.ui-review-shots/`），`git status` 不留未跟踪产物，临时 dev server 用完关掉。
- 每道闸门要能红一次：造一次违规确认退出码非 0。
- 交接：换会话或压缩后续接用 `node dsh-expert-team-kit/bin/handoff.mjs` 五段（decided / rejected / risks / files / remaining）；`check` 缺段退出码 2。
