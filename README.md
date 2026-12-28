<p align="center">
  <img src="docs/assets/hero.svg" width="100%" alt="HX-AI-Review: 每次 push / PR 用 AI 审代码与给 Agent 读的文档, 看板娘穿白大褂拿着审查板, 把一面审查旗钉在流过的 diff 行上">
</p>

<p align="center">
  <a href="https://github.com/HengXin666/HX-AI-Review/actions/workflows/quality-code.yml"><img alt="quality-code" src="https://github.com/HengXin666/HX-AI-Review/actions/workflows/quality-code.yml/badge.svg"></a> <a href="https://github.com/HengXin666/HX-AI-Review/actions/workflows/quality-docs.yml"><img alt="quality-docs" src="https://github.com/HengXin666/HX-AI-Review/actions/workflows/quality-docs.yml/badge.svg"></a> <img alt="version v0.3" src="https://img.shields.io/badge/version-v0.3-3ee08f?style=flat-square"> <img alt="Node 22.19+" src="https://img.shields.io/badge/Node-22.19%2B-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white"> <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-type%20stripping-3178C6?style=flat-square&logo=typescript&logoColor=white"> <img alt="Cloudflare Workers D1 R2" src="https://img.shields.io/badge/Cloudflare-Workers%20%C2%B7%20D1%20%C2%B7%20R2-F38020?style=flat-square&logo=cloudflare&logoColor=white"> <img alt="golden replay precision 1" src="https://img.shields.io/badge/golden%20replay-precision%201-ff7eb6?style=flat-square"> <a href="LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-58c4ff?style=flat-square"></a>
</p>

<p align="center">
  <b>代码一改, 过时的 AGENTS.md 和有问题的那一行, 在 PR 上当场被钉出来</b><br>
  context CR 与 code CR / L0 确定性检查 / finder -> verifier 两段 / 模型直连, CF 只管配置与存储
</p>

<p align="center">
  <img src="docs/assets/terminal.svg" width="100%" alt="终端卡: context-cr 的 l0 在演示仓库 demo-api 上报出 HC-CONTEXT, CX-DEADREF, CX-ORPHAN 三条发现, eval 离线重放黄金集 v1 得到 10 个样例 precision 1, 9 个该报的全报出, 0 误报">
</p>

---

# HX-AI-Review (hx-context-review)

在业务仓库每次 push / PR 时做两种 AI review, 一次运行只跑一种:

- context CR (原有): 检查 AGENTS.md, README.md, SKILL.md 与 docs 这些 "给 Agent 读的上下文" 是否仍与代码一致.
- code CR (新增): 审 diff 本身, 找逻辑错误, 边界条件, 错误处理, 并发与资源, 安全边界, 以及与既有设计相悖之处.

两种 CR 共用同一条流水线, 同一份报告契约与同一份月预算, 只在审什么, 提示词, 规则命名空间与产物上不同. 当前版本 v0.3.

## 它是怎么工作的

<p align="center">
  <img src="docs/assets/flow.svg" width="100%" alt="数据流卡: checkout, init, L0, scope, finder 到 verifier, 入库与回写六步, 虚线从左往右流">
</p>

一句话流程: init 取配置 -> pi 直连模型 -> 结果入库 CF. 模型请求不经过 Cloudflare; CF 只做配置下发 (api_url + api_key), 存储 (D1/R2) 与总览页 (Pages + Access).

1. **checkout**: `fetch-depth: 0` 拿完整历史, 算出上次审到的 last_sha 到 head 的区间
2. **init**: `GET /init` 换回 api_url, api_key, 模型分级与抑制表; api_key 立刻 `::add-mask::`, 写进 0600 临时文件
3. **L0**: 只对 context 跑 HC-CONTEXT, HC-BUDGET, HC-DOCNAME, CX-DEADREF, CX-SKILL, CX-ORPHAN; 新 Error 让 check 变红
4. **scope**: context 下是 diff -> 祖先 AGENTS 链 + 反向引用, code 下是 diff 的 hunk; 为空就结束, 0 次模型调用
5. **finder -> verifier**: finder 用只读工具找问题, 每个候选在新的 verifier 会话里被尝试反驳, 只有 `confirmed` 留下
6. **入库 + 回写**: POST /runs 入库, context 的补丁推到 `hx-ctx/patch-<sha>`, PR 上更新同一条评论

<details>
<summary>架构图</summary>

![architecture](assets/context-review-arch.webp)

</details>

详细设计见 [docs/architecture/overview.md](docs/architecture/overview.md).

## 特性

<p align="center">
  <img src="docs/assets/features.svg" width="100%" alt="特性卡: context CR, code CR, L0 确定性检查, finder 与 verifier, key 不落地, CF 只管配置与存储六格">
</p>

<p align="center">
  <img src="docs/assets/metrics.svg" width="100%" alt="指标卡: context-cr 141 个测试全过, 黄金集 9 个该报的全报出 0 误报 (replay), 6 条 L0 规则, 每条 PR 最多发表 5 条评论">
</p>

<details>
<summary>这几个数从哪来</summary>

| 数 | 出处 |
|---|---|
| 141 个测试 | `pnpm --filter context-cr test`, 2026-12-28 在 Node 22.24 上跑, 141 pass 0 fail |
| 9 / 9, 0 误报 | `node context-cr/src/cli.ts eval`: 黄金集 v1, 10 个样例, replay 模式 (不调模型), precision 1, 9 TP 0 FP, 0 critical miss |
| 6 条 L0 规则 | `context-cr/src/l0/index.ts` |
| 每条 PR 最多 5 条 | [context-cr/README.md](context-cr/README.md) "代码 CR 还看什么" |

</details>

## 快速开始

### 业务仓库接入 (摘要)

```yaml
name: context-review
on:
    push:
        branches: [main]
    pull_request:
jobs:
    context-review:
        uses: HengXin666/HX-AI-Review/.github/workflows/review.yml@v1
        with:
            endpoint: https://hx-context-review.<subdomain>.workers.dev
            kind: context
        secrets:
            HX_CTX_TOKEN: ${{ secrets.HX_CTX_TOKEN }}
```

`kind` 缺省为 `context`. 想同时跑代码 CR 就再加一个 job, 传 `kind: code`, 两者各有自己的 concurrency group, 互不取消. 仓库在总览页登记的 kind 必须包含请求的 kind, 否则 /init 返回 400.

完整步骤见 [docs/tutorials/onboard-repo.md](docs/tutorials/onboard-repo.md).

Cloudflare 一侧 (Worker, D1, R2, Pages 与 Access) 第一次要先部署一次, 见 [docs/tutorials/deploy-cf.md](docs/tutorials/deploy-cf.md).

## 目录

| 路径 | 作用 |
|---|---|
| [context-cr/](context-cr/README.md) | GitHub runner 侧: L0 确定性检查, context_scope / code_scope, pi finder -> verifier, 入库与回写 |
| [cf-admin/](cf-admin/README.md) | Cloudflare 侧: Worker (/init, /runs, /feedback, /api), D1 schema, R2, 总览 Pages |
| [.github/workflows/review.yml](.github/workflows/review.yml) | 给业务仓库调用的可复用 workflow |
| [docs/architecture/overview.md](docs/architecture/overview.md) | 架构文档 (先读这篇) |
| [docs/reference/report-contract.md](docs/reference/report-contract.md) | 报告契约与规则表, 与 hx-agent-code 同一契约 |
| [docs/reference/api/cf-admin.yaml](docs/reference/api/cf-admin.yaml) | Worker HTTP 契约 (OpenAPI) |
| [docs/tutorials/onboard-repo.md](docs/tutorials/onboard-repo.md) | 业务仓库接入 (10 行调用方 workflow) |
| [.github/workflows/deploy-cf.yml](.github/workflows/deploy-cf.yml) | 手动触发的 Cloudflare 一键部署 |
| [docs/reference/quality/pipeline.md](docs/reference/quality/pipeline.md) | 代码质量流水线: 触发, 每项检查验证什么, 变更时同步规则 |
| [docs/tutorials/deploy-cf.md](docs/tutorials/deploy-cf.md) | 一键部署 Worker, D1, R2, Pages 与 Access 配置 |
| [docs/decisions/2026-10-11-pi-runner-direct-model.md](docs/decisions/2026-10-11-pi-runner-direct-model.md) | 为什么 pi 在 runner 直连模型, CF 只管配置与存储 |
| [docs/decisions/2026-10-25-dual-cr-kind.md](docs/decisions/2026-10-25-dual-cr-kind.md) | 为什么在既有契约上加 kind 维度, 而不是拆成两个服务 |
| [docs/reference/quality/inventory.md](docs/reference/quality/inventory.md) | hx-agent-code 门禁安装清单与未完成项 |

## 项目进展

<p align="center">
  <img src="https://raw.githubusercontent.com/HengXin666/HX-AI-Review/readme-stats/stats.svg" width="100%" alt="进展卡: 提交数, 合入的 PR, 净增代码行与活跃天数, 净代码行折线与每日提交柱, 由 readme-stats 工作流从 git 历史重画">
</p>

## 路线图

- [x] context CR v0.3: pi 在 runner 直连模型, CF 只管配置与存储 (#1)
- [x] code CR 与双 kind 共用一条流水线 (#18, [决策](docs/decisions/2026-10-25-dual-cr-kind.md))
- [x] CF 总览页账号验证 (#2)
- [x] 规则引擎与 md+json 报告契约 (#6), 本地 diff 模式与六类测试编排 (#8)
- [x] code CR 显示 diff, 分组与行级证据检查 (#34)
- [x] 用黄金集离线重放给 code CR 打分, 收紧 diff 范围 (#37)
- [x] 实时通道, GitHub App 与 webhook 触发 (#39)
- [x] 接入仓库治理规范 (#40)
- [ ] AST 类规则 HC-BOUNDARY, HC-DATA, HC-CYCLE, HC-LITERAL, HC-ABSPATH ([inventory](docs/reference/quality/inventory.md) 未完成项)
- [ ] lint (HC-LINT, 需批准 eslint) 与文本类 HC-TEXT, HC-DOCSIZE, HC-COMMENT (同上)
- [ ] HC-NOTES 接线, HC-PERF 预算, HC-CONTRACT 契约测试, 元门禁 HC-META, Agent/Git hooks (同上)

## 开发

需要 Node 22.19+ 与 pnpm (版本见 package.json 的 packageManager).

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm l0            # 用本工具检查本仓库自己的上下文
pnpm local:diff    # 本地 diff-only 检查, 写 local-review.{md,json}
pnpm quality:docs  # hx-agent-code 文档门禁
```

贡献流程见 [CONTRIBUTING.md](CONTRIBUTING.md).

## 参与贡献

1. 先开 issue 说清问题, 在自己的分支上改, 提交信息按 [.github/commit-convention.yml](.github/commit-convention.yml) (`type(scope): 描述`)
2. 提交前跑 [AGENTS.md](AGENTS.md) "完成前" 那一行: typecheck, test, l0, local:diff, format:check, doc-links
3. PR 正文写 `## Why` 与 `Closes #N`, CI 全绿后 squash 合入
4. README 的卡片由 [docs/assets/showcase.json](docs/assets/showcase.json) 生成: 改 `showcase.json`, 再按 HX-Home 的 `hx-readme-showcase` skill 重新生成, 不手改 SVG; 进展卡由 [readme-stats](.github/workflows/readme-stats.yml) 工作流从 git 历史重画到 `readme-stats` 分支

## 许可

[MIT](LICENSE) (c) 2026 Heng_Xin

<p align="center">
  <img src="docs/assets/art/sticker.png" width="96" alt="看板娘和小机器人审查员击掌">
  <br>
  <sub>context CR 和 code CR 都过了, 看板娘和小机器人审查员击个掌</sub>
</p>
