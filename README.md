<h1 align="center">SourceLens</h1>
<p align="center">让分散、复杂源码仓库中的自动化任务变得简单。</p>
<p align="center">统一配置接口 · 按需定位源码 · 结构化生成结果</p>

SourceLens 面向源码仓库提供统一的自动化任务接口：在一个 YAML 中描述仓库范围、判定要求和输出规则，即可执行召回、Agent 核验和后处理流水线。

分析覆盖仓库中的跨文件、跨目录、跨语言依赖，以及源码、配置和生成脚本之间的关联。针对这类仓库级任务，通常需要反复编写扫描脚本、串联模型调用、校验结果并处理重试。SourceLens 将这些执行机制集中管理，让使用者专注于任务本身。

### 可以做什么

- **字段与接口使用提取**：定位访问入口，沿必要的参数、别名和配置引用核验实际使用。
- **迁移范围梳理**：收集需要变更的代码位置，由 Agent 判定迁移条件，再生成结构化清单。
- **代码审查与规则检查**：以 AST 规则缩小范围，按任务要求核验并聚合结果。

每个任务通过规则、prompt、结果 Schema 和后处理表达式定义，复用同一套并发、缓存、工具和校验机制。

![SourceLens CLI 使用效果示意](docs/images/cli-demo.svg)

*示例数据：实时查看审核进度，完成后读取 JSON 结果。*

---

### 安装

需要 Node.js 22+、npm，以及系统 `find`、`grep` 命令。

```sh
git clone https://github.com/BadArgument/SourceLens
cd SourceLens
npm ci
```

### 运行：npm start

在任务 YAML 中配置源码仓库路径、召回规则、模型密钥和后处理表达式，然后运行：

```sh
npm start task.yaml
```

将最终结果保存为 JSON 文件：

```sh
npm start task.yaml > result.json
```

默认读取有效的已完成批次缓存。需要重新审核时，将 `--no-cache` 放在 npm 参数分隔符 `--` 后：

```sh
npm start task.yaml -- --no-cache > result.json
```

- 最终 JSON 输出到 stdout，进度和错误输出到 stderr；重定向结果时仍可实时查看进度。
- review 显示批次、文档和生成项数量，进度条适应终端宽度。
- 任务文件路径相对当前工作目录；源码仓库路径相对任务 YAML 所在目录。

### 统一任务接口

三个模块分别描述“在哪里查找”“如何判断”“如何组织结果”，全部在同一个 YAML 中配置：

- **recall**：根据代码结构召回候选。支持多来源聚合，当前提供 ast-grep 来源。
- **review**：Agent 读取局部证据，并发核验候选，通过 Schema 约束的 submit 工具生成结果。
- **postprocess**：将表达式编译为 JavaScript，通过 jiti 执行聚合、去重、排序等操作，输出 JSON。

```yaml
version: 1
id: my-analysis
recall:
  inputs:
    paths: [./source]
  sources:
    - id: code
      type: ast-grep
      rules: []
review:
  agent:
    model:
      api: openai-responses
      baseUrl: REPLACE_WITH_MODEL_BASE_URL
      id: REPLACE_WITH_MODEL_ID
      apiKey: REPLACE_WITH_API_KEY
    prompt: 核验候选中的实际字段使用。
    shardSize: 8
  schema:
    type: object
  scheduler:
    concurrency: 8
postprocess:
  $var: [raw]
```

以上展示配置层级；按任务补充 AST 规则和结果 Schema。各模块独立维护配置 Schema，召回来源和模型配置具有扩展接口。

### 模型与工具

支持 OpenAI Completions、OpenAI Responses 和 Anthropic Messages 协议；模型地址、ID 和 apiKey 由任务文件指定。真实密钥请保存在 Git 忽略的本地私有配置中，不要提交到版本库。

Agent 使用 `read`、`ls`、`find`、`grep` 获取证据，使用 `submit` 提交结果。文件访问限定在输入根目录，源码内容视为数据；模型只需核验任务规则定位的候选。

每个审核批次完整保留多轮消息和工具结果，不提供 compact，不压缩或自动裁剪上下文。使用精确召回规则、合适的分片和按需读取控制任务规模。

后处理通过 jiti 在当前进程执行，请使用可信任务配置。

### 文档

- [使用指南](docs/usage.md)：完整配置、命令、缓存、工具边界和扩展方式。
- [配置示例](examples/task.yaml)：单文件三阶段任务。
- [任务编写 Skill](skills/task-authoring/SKILL.md)：指导 Agent 调研代码并编写任务 YAML。

---

### 许可证

见 [LICENSE](LICENSE)。
