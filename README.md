# GitHub Sort Out · SQLite + RAG

<p align="center">
  <img src="./docs/images/dashboard.png" width="92%" alt="GitHub Sort Out AI 仓库资料库" />
</p>

本地仓库资料库：GitHub 数据、分类、README、详细说明、个人用途、备注与检索片段均保存到 SQLite。点击整理只处理新增和失败项，已整理项不重复调用模型。

## 启动

需要 Node.js 22.18+，使用内置 `node:sqlite` 与 FTS5，无需安装第三方依赖。

```sh
cd /Users/tony.zou/Desktop/demo/github_sort_out
npm start
```

打开 <http://127.0.0.1:4318>；也可双击 `启动.command`。终端出现 SQLite 实验特性提示是当前 Node 22 的正常提示。停止服务按 Ctrl+C。

## 已有数据自动迁移

首次升级启动时，将 `data/repositories.json` 迁入 `data/repositories.sqlite`，原 JSON 保持原样作为升级前备份。迁移在一个事务中完成并记录标记；后续启动不会重新导入或覆盖你的修改。新安装没有 JSON 时，导入内置的 2026-12-04 `maoemao` 122 条分类快照。

随项目提供的 `seed-readmes.json` 含此前取得的 114 份公开 README。迁移时匹配到对应仓库就写入 SQLite、生成原文摘录和检索片段，不调用模型。8 个未取得 README 的仓库明确保留缺失提示。摘录可能为英文，不是 AI 编写的中文分析。

数据库使用 WAL、事务与外键；账号数据相互隔离，用 GitHub 仓库 ID 去重。同步只更新公开元数据，个人用途和备注保留。

## 使用方式

### 1. 配置模型

网页「连接与配置」填写 GitHub 用户名、LLM Base URL、模型 ID 和 API Key。

- 兼容 OpenAI Chat Completions 协议：`/chat/completions`。
- Base URL 通常形如 `https://api.example.com/v1`，以你的服务商文档为准。
- GitHub Token 可选，仅用于获取公开资料，提高 GitHub API 额度。
- 也可复制 `.env.example` 为 `.env` 配置；非空环境变量优先，网页相应字段会禁用。
- LLM/GitHub/Embedding Key 保存在本机 `data/settings.json`（明文，文件权限 0600），不会返回给浏览器或进入分类导出。

### 2. 增量整理

「整理仓库」读取 GitHub 当前公开仓库，按 ID 判断已完成状态。只为新增和失败项请求模型，并生成分类、简要说明、150–400 字中文详细说明、关键能力、适用场景、明确技术栈与限制。

每个结果单独落盘；重启后保留。连续失败 3 条暂停本轮。已有分类、用途和备注不会因增量更新被覆盖。没有 Key 时也能同步元数据，新增项进入待整理状态。

### 3. 补全旧仓库详细说明

- 点击全局「补全详细说明」，处理尚未完成 AI 详细说明的仓库。
- 或打开「详情与备注」，点击「补全此仓库说明」。
- 缓存 README 优先使用，未缓存则从 GitHub 读取。
- 与分类状态分开管理：补全不会重新分类，不改变你的备注和用途，已补全项跳过。
- 未配置 Key 时仍可查看现有用途、项目描述与 README 原文摘录。

### 4. 一个搜索框，自动选择模式

页面只保留下方「搜索仓库资料库」一个搜索框。输入关键词、网址或自然语言问题，按回车或点击「搜索」，仓库卡片与回答使用同一次检索结果。筛选条件默认折叠。

- 未设置 LLM Key：自动使用本地 SQLite 全字段模糊搜索，不调用聊天或 Embedding 接口。
- 有 Key 但没有模型名：也自动使用本地搜索，并提示原因。
- 已配置聊天模型：自动走 RAG，返回相关仓库卡片、回答和出处。
- 同时已配置并建立向量索引：全文与向量融合的 Hybrid RAG。
- 未配置向量或向量服务失败：使用全文 RAG，并说明当前模式。
- 聊天服务不可用、限流、Key 错误或返回异常：自动退回本地搜索，仍显示仓库卡片。
- 清空搜索框恢复全部仓库。打字本身不触发模型请求，提交后才搜索；后台进度轮询也不重复调用搜索模型。

本地搜索覆盖名称、网址、描述、主题、Topics、GitHub 用户、个人用途、备注、详细说明、功能、技术栈、限制与 README。支持任意片段，多个空格分隔词采用 AND。可展开筛选条件组合语言、自有/Fork、用途、所有者等条件。

### 5. Hybrid RAG 检索结果

RAG 使用问题扩展与结构化条件 → SQLite 筛选和统计 → 全文召回 + 可选向量召回 → RRF 排名融合 → 带出处的回答。仓库卡片先显示语义召回结果，再补充同一范围内直接匹配关键词的仓库，去重显示。

侧栏分类和展开的筛选条件优先于模型生成的条件；问题文本不会先被作为 SQL 精确关键词条件套在向量召回前，避免误过滤语义相关仓库。模型不生成或执行任意 SQL。统计来自结构化筛选范围，不能将其当作语义命中数。「查看检索条件与统计」可核对过程。

回答附来源链接和证据摘录；程序拒绝未检索到的来源 ID 与越界引用。模型判断仍需结合出处核实。普通本地搜索只展示匹配仓库，不生成回答。

### 6. 可选 Embedding

在配置中展开「Embedding 向量检索」，填服务商支持的 Embedding 模型 ID。Base URL / Key 可独立配置；留空沿用 LLM 配置。接口需兼容 `/embeddings`，聊天模型名不能当作 Embedding 模型名。

点击「建立向量索引」：按 16 个片段一批生成向量并存入 SQLite，已有同模型/同端点的向量跳过。示例快照约 1700 多个片段，完整建立向量索引会调用供应商接口并消耗额度，可不启用。问答时在通过 SQL 筛选的向量上计算余弦相似度，再与全文结果做 RRF 融合。适合目前百级仓库的本地规模，没有依赖外部向量数据库。

修改说明、备注、名称或 Topics 后，相应检索片段与向量会重新生成/失效；仅推送时间变化不会重复向量化。换 Embedding 模型或端点时使用独立索引空间。页面显示当前模型的向量覆盖量。

## 多主题与多用途

主题和个人用途使用复选标签，可同时选择多项。主题全不选时保存为「其他与待确认」；用途全不选表示未标记。旧单选值自动迁移为一项，备注和已有向量保留。新模型分类也可返回多个主题。

SQLite 通过 `repository_categories` 和 `repository_uses` 关联表保存多对多关系。主题侧栏、用途筛选、本地搜索和 RAG 均匹配完整标签集合；同一主题/用途维度选择多项采用 OR，不同维度采用 AND。一个仓库可计入多个主题，主题数量合计可能大于仓库数。

API 编辑使用 `categories: string[]` 和 `personalUses: string[]`，仍兼容旧的 `category`、`personalUse` 单值参数。导出包含完整数组；旧标量字段保留首项。

## 数据与备份

| 文件/表 | 内容 |
| --- | --- |
| `data/repositories.sqlite` | 当前权威仓库数据库 |
| `accounts` | 账号、同步时间、初始快照时间 |
| `repositories` | 仓库元数据、说明、Topics、个人用途和备注 |
| `repository_fts` | 仓库字段 trigram 全文索引 |
| `chunks` / `chunk_fts` | RAG 原文片段和全文索引 |
| `embeddings` | 片段 ID、模型/端点空间、向量 |
| `meta` | 一次性迁移标记 |
| `data/repositories.json` | 升级前 JSON，迁移后不再改写 |
| `data/settings.json` | 本地配置与 Key，与仓库数据分开 |

「导出分类数据」导出包含仓库、README、个人用途和备注的 JSON，不包含 Key 与向量。完整备份请先停止服务，再复制整个 `data/` 目录；正在运行时不要单独复制 SQLite 主文件而遗漏 WAL。恢复也先停止服务，再恢复完整备份。

本机服务仅监听 `127.0.0.1`。普通搜索不向模型发数据。AI 分类/说明会发送公开资料；RAG 问答及向量建立会发送问题和检索资料，可能包含个人用途和备注，只发送到你配置的服务。README、模型输出作为不可信文本展示，不直接渲染其中 HTML。

## 验证与接口

```sh
npm test
```

测试覆盖迁移/重启、增量跳过、失败重试、多字段模糊查询、联合筛选、用途备注保留、全文/向量失效、索引缓存、RAG 过滤及引用验证；使用模拟 LLM/Embedding，不消耗额度。真实模型效果需要配置你的 Key 后检验。

- `GET /api/repositories?q=片段&origin=fork&personalUse=近期学习`：SQLite 查询与筛选。
- `GET /api/repositories/:id`：详细资料与 README。
- `PUT /api/repositories/:id`：修改 `categories`、`personalUses`、`notes`（兼容旧单值字段）。
- `POST /api/organize`：增量同步/分类。
- `POST /api/enrich`：补全说明，可传 `{"ids":[仓库ID]}`。
- `POST /api/index`：增量 Embedding 索引。
- `POST /api/search`：统一入口，`{"query":"搜索内容","filters":{"origin":"fork"}}`；自动选择 RAG 或本地搜索。
- `POST /api/ask`（兼容旧接口）：`{"question":"问题","filters":{"origin":"fork"}}`。
- `GET /api/job`：后台任务进度。
- `GET /api/export`：不含 Key 的仓库数据导出。

实现参考：[Node SQLite](https://nodejs.org/api/sqlite.html)、[SQLite FTS5](https://sqlite.org/fts5.html)、[GitHub 仓库 API](https://docs.github.com/en/rest/repos/repos#list-repositories-for-a-user)。
