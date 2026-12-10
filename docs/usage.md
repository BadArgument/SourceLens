# SourceLens 使用指南

SourceLens 面向分散、复杂的源码仓库提供统一配置接口，简化仓库级自动化任务：通过 AST 规则定位候选，由 Agent 沿跨文件、跨目录和跨语言引用核验证据并生成结构化结果，再用确定性的后处理表达式输出 JSON。

```text
recall                 review                         postprocess
规则召回候选文件  →  并发核验并提交结构化结果  →  聚合、去重、排序与输出
```

三个阶段在同一个 YAML 中配置，各模块独立维护配置 Schema 和读取逻辑。

## 安装

准备 Node.js 22+、npm，以及系统 `find`、`grep` 命令。在项目目录执行：

```sh
npm ci
```

ast-grep、模型客户端和 jiti 随 npm 依赖安装。运行审核前，需要配置可用的模型服务，在本地任务文件中填写 apiKey。

## 快速开始

1. 创建任务 YAML，设置输入路径、AST 规则、模型信息和审核 prompt。
2. 在本地任务 YAML 的 `review.agent.model.apiKey` 中填写密钥。
3. 执行任务，将最终 JSON 重定向到文件：

```sh
npm start my-task.yaml > result.json
```

运行时必须显式传入任务 YAML，不预设默认文件；仓库中的 `examples/task.yaml` 提供配置参考。

进度和错误写入 **stderr**，最终 JSON 写入 **stdout**。终端进度条根据窗口宽度调整，review 显示已完成批次、成功文档和生成项数量，以及运行数、重试数和失败数。重定向进度时使用普通文本行。

### 分阶段执行

```sh
npm run dev -- recall my-task.yaml
npm run dev -- review my-task.yaml
npm run dev -- export my-task.yaml > result.json
```

| 命令 | 行为 | 请求模型 |
| --- | --- | --- |
| `recall` | 执行召回并保存候选、覆盖报告 | 否 |
| `review` | 读取候选，核验并保存批次结果 | 是，缓存命中除外 |
| `export` | 检查结果完整性，执行 postprocess 并输出 JSON | 否 |
| `run` | 顺序执行以上三个阶段 | 是，缓存命中除外 |

构建后也可以直接使用 CLI：

```sh
npm run build
node dist/cli.js run my-task.yaml > result.json
```

`export` 是第三阶段的 CLI 命令名，对应 YAML 中的 `postprocess` 模块。

## 任务配置

下面是一份字段提取任务。替换输入目录、模型地址和模型 ID 后即可使用；模型地址由服务提供方给出。

```yaml
version: 1
id: field-usage

recall:
  inputs:
    paths: [./source]
    include: ["**/*.cpp", "**/*.h"]
    exclude: ["**/.git/**", "**/node_modules/**"]
  sources:
    - id: accessors
      type: ast-grep
      rules:
        - id: member-call
          language: Cpp
          rule:
            all:
              - kind: call_expression
              - has:
                  field: function
                  kind: field_expression

review:
  agent:
    model:
      api: openai-responses
      baseUrl: REPLACE_WITH_MODEL_BASE_URL
      id: REPLACE_WITH_MODEL_ID
      apiKey: REPLACE_WITH_API_KEY
    prompt: |
      核验候选中的字段访问，读取必要的类型和传参上下文。
      根据目标消息的实际字段访问生成字段需求。
      字段名使用目标消息起点的完整路径，嵌套字段用点分隔。
    shardSize: 8
  schema:
    type: object
    additionalProperties: false
    required: [used_field]
    properties:
      used_field:
        type: string
        minLength: 1
  scheduler:
    concurrency: 8
    requestsPerMinute: 20
    tokensPerMinute: 120000
    maxAttempts: 3
    retryDelayMs: 1000

postprocess:
  fields:
    $sort:
      - $unique:
          - $map:
              - {$var: [raw]}
              - $evalfn: [[item], item.used_field]
```

### recall：召回

- `inputs.paths`：一个或多个输入根目录，相对任务 YAML 所在目录解析。
- `inputs.include/exclude`：文件 glob；默认 include 为 `**/*`，默认 exclude 为 `.git`、`node_modules` 目录。
- `sources`：召回来源列表，当前提供 `type: ast-grep`。
- 每个来源具有唯一 `id`，包含一组 AST 规则；每个来源内的规则 ID 也必须唯一。
- 每条规则配置 `language`，并在内嵌 `rule` 与外部 `ruleFile` 中选择一种；`ruleFile` 路径相对任务 YAML 解析。
- 规则可以配置自己的 `include/exclude`，进一步限制扫描范围。

多个来源按输入根目录和文件合并候选，匹配标识保留为 `来源ID/规则ID`。同一文件的多个匹配范围交给同一个候选索引。

规则应根据实际代码结构定位使用入口，并覆盖相关别名、封装或配置来源。宽泛的全文件调用匹配会增加审核成本；精确规则配合必要的数据流追踪更适合字段提取任务。

### review：判定生成

`agent.model` 配置 `api`、`baseUrl`、`id`、`apiKey`。当前支持：

- `openai-completions`
- `openai-responses`
- `anthropic-messages`

密钥直接从任务 YAML 的 `apiKey` 读取；示例使用占位值，含真实密钥的任务文件请保持本地私有并排除版本控制。`agent.prompt` 直接内嵌任务要求；框架提供工具使用和 submit 约束，用户 prompt 专注业务核验。

`shardSize` 是**每批候选文档数**，不是总批次数。`concurrency` 控制并行批次上限，实际并行数还取决于候选数量、缓存和限流。单个 Agent 内工具调用按顺序处理。

调度配置的默认值如下，`concurrency` 必须显式填写：

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `requestsPerMinute` | 20 | 本进程模型请求配额 |
| `tokensPerMinute` | 120000 | 本进程估算 token 配额 |
| `maxAttempts` | 3 | 每批最大尝试次数，含首次 |
| `retryDelayMs` | 1000 | 重试基础等待时间 |

#### 结果提交

`review.schema` 定义每个结果项的 JSON Schema。框架将其包装为 submit 工具的参数 Schema：

```json
{"items": [{"used_field": "author_id"}]}
```

工具定义与运行时校验使用同一份 Schema。校验对原始参数执行严格 Schema 检查，不自动转换类型、补默认值或删除额外字段。格式错误通过工具反馈交由模型修正。

`{"items":[]}` 是有效结果。只有有效 submit 才标志批次完成，纯文本输出不作为结果。提前停止的批次按调度策略重试，重试耗尽后保存失败记录；最终导出要求全部批次成功。

当前执行限制为每批 20 轮模型响应、40 次工具调用和 120 秒总期限。总期限包含限流等待、模型请求和工具执行，定义位于 `src/agent-policy.ts`。

### postprocess：后处理

`raw` 是全部成功批次提交的结果项组成的数组。普通 JSON 对象、数组和标量直接构造输出；表达式对象采用单个 `$` 函数键，参数放在数组中。

| 表达式 | 用途 |
| --- | --- |
| `$var: [name]` | 读取变量 |
| `$with: [name, value, expression]` | 在表达式内绑定局部变量 |
| `$fn: [[params...], expression]` | 构造表达式函数 |
| `$evalfn: [[params...], "expression"]` | 构造受限计算函数 |
| `$eval: ["expression"]` | 计算当前作用域中的表达式 |
| `$map/$filter: [collection, fn]` | 映射或筛选数组、对象表 |
| `$unique/$sort: [array, fn?]` | 按元素或计算键去重、稳定升序排序 |
| `$fold: [array, fn, initial]` | 累积计算，初值必填 |
| `$get: [target, key]` | 读取对象键或数组索引 |
| `$if: [condition, then, else]` | 选择分支 |

数组 map/filter 回调参数为 `(item, index)`，对象表为 `(key, value)`；fold 为 `(acc, item, index)`。筛选和条件表达式要求布尔结果。

后处理逐节点编译为 JavaScript，通过 jiti 加载，并注入集合执行函数。最终结果经 JSON 校验后输出，编译源码保存为内部状态目录中的 `postprocess.js`。

## 缓存与失败恢复

默认读取有效的已完成批次缓存。强制重新审核使用：

```sh
npm start my-task.yaml -- --no-cache > result.json
```

这里的 `--` 用于将参数传给项目 CLI。`--no-cache` 跳过批次缓存，仍保存新结果。

内部状态保存在任务 YAML 同目录的 `.state/<id>/`，包含候选、覆盖报告、批次结果、审核指纹和编译源码。状态由工具内部管理，文件输出由 shell 重定向完成。

缓存通过候选、审核配置和已读取文件/目录快照验证。审核配置改变或快照失效时重新核验；召回配置改变时需要重新执行 recall。独立 export 会检查批次完整性及审核指纹。

失败批次重试时，已成功批次继续保留。修复配置或服务问题后再次执行任务即可恢复。

## 文件工具与执行边界

Agent 使用 `read`、`ls`、`find`、`grep`、`submit`：

- 文件访问限定在输入根目录内的常规文件，并应用排除规则与敏感文件过滤；拒绝路径越界和符号链接。
- `find.pattern` 是文件名 glob；`grep.pattern` 默认使用 POSIX 扩展正则，`literal: true` 切换固定字符串匹配。
- grep 支持路径、文件 glob、大小写、上下文和匹配行数限制；命令通过参数数组调用。
- 工具读取可以沿引用扩展到输入根目录内的其他文件；输入根目录应覆盖所需头文件、配置和字段定义。

模型请求使用配置的服务地址。源码内容经工具结果进入模型上下文，请按代码保密要求选择服务。

后处理配置应来自可信来源：jiti 在当前 Node.js 进程中执行，表达式静态校验之外的隔离需要由部署环境提供。

## 开发与扩展

```sh
npm run typecheck
npm run lint
npm test
npm run build
```

测试使用临时目录中的模拟源码、任务配置和模型响应，独立完成验证。

| 模块 | 职责 |
| --- | --- |
| `src/config.ts` | 解析 YAML、组合模块 Schema、组装任务 |
| `src/config/common.ts` | `ConfigModule` 接口与统一严格校验 |
| `src/config/recall.ts` | 召回配置、来源 Schema 注册、规则及路径规范化 |
| `src/config/review.ts` | 模型配置、提交项 Schema 与调度默认值 |
| `src/config/postprocess.ts` | 后处理配置与表达式校验 |
| `src/recall.ts` / `src/recall/ast-grep.ts` | 来源派发、候选合并与 AST 扫描 |
| `src/agent.ts` / `src/model-client.ts` | Agent 循环与模型适配 |
| `src/agent-protocol.ts` | 工具定义、系统指引和结果校验 |
| `src/scheduler.ts` | 并发、限流与重试 |
| `src/review-plan.ts` / `src/state-store.ts` | 批次指纹与内部状态存储 |
| `src/compiler.ts` / `src/transform-runtime.ts` | 后处理编译与执行函数 |
| `src/pipeline.ts` | 三阶段编排 |

新增召回来源时，分别提供 `RecallSourceConfig` 的 Schema/读取器和 `RecallProvider` 执行器。`createReviewConfig` 可扩展模型 Schema，`createPostprocessConfig` 可扩展后处理形状 Schema。

## 许可证

见 [LICENSE](../LICENSE)。

### 完整模型信息

`review.agent.model` 同时支持简略连接信息和 SDK 模型元数据。可选字段包括 `name`、`type: chat`、`input`、`contextWindow`、`maxTokens`、`reasoning`、`headers`、`inputLimits`、`thinkingLevelMap`、`promptCache`、`samplingParams`、`samplingParamsByThinkingLevel`、`compat`。兼容参数按模型 API 使用对应的 SDK Schema 校验。

```yaml
review:
  agent:
    model:
      api: openai-responses
      baseUrl: REPLACE_WITH_MODEL_BASE_URL
      id: REPLACE_WITH_MODEL_ID
      apiKey: REPLACE_WITH_API_KEY
      name: My model
      input: [text, image]
      contextWindow: 272000
      maxTokens: 16384
      reasoning: true
      thinkingLevelMap: {high: high}
      compat: {supportsStrictMode: true}
    request:
      reasoning: high
      temperature: 0.5
      cacheRetention: short
    prompt: 核验候选字段。
    shardSize: 8
  schema: {type: object}
  scheduler: {concurrency: 8}
```

`model.reasoning` 表示模型能力，`request.reasoning` 选择本次请求的推理档位。`request` 还支持 `samplingParams`；模型默认采样参数通过 `model.samplingParams` 配置。`maxTokens` 用于实际请求及限流预估，较大值应配合调整 token 配额。

省略可选字段时默认使用模型 ID 作为名称、文本输入、128000 上下文、4096 输出上限及 `reasoning: false`。上下文窗口作为模型元数据传给 SDK。每个批次完整保留多轮消息及工具结果，不提供 compact，不压缩或自动裁剪上下文；任务规模通过召回精度、分片和按需读取控制。批次总期限为 120 秒。
