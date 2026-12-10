# 单文件配置参考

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
      baseUrl: REPLACE_WITH_CONFIRMED_BASE_URL
      id: REPLACE_WITH_CONFIRMED_MODEL_ID
      apiKey: REPLACE_WITH_API_KEY
    prompt: |
      核验候选中的目标消息字段访问，沿必要参数和别名确认接收者。
      先读取索引范围，按引用需求补读定义，聚焦目标类型的实际访问。
      全部候选已分类、实际字段已确定时结束，遇到待解析依赖时报告具体阻碍。
    shardSize: 8
  schema:
    type: object
    additionalProperties: false
    required: [used_field]
    properties:
      used_field: {type: string, minLength: 1}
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

这条 member-call 规则演示结构；实际任务需依据代码收敛接收者、调用入口和文件范围。

## 参数语义

- 输入路径、外部 `ruleFile` 相对任务 YAML；来源当前支持 `ast-grep`，允许多个来源。
- 规则配置 `rule` 或 `ruleFile` 之一；来源内规则 ID 唯一，来源 ID 唯一。
- `shardSize` 是每批候选文档数。实际批次数由候选数和分片大小决定；分片大小影响单个 Agent 核验量。
- 模型必填 `api`、`baseUrl`、`id`、`apiKey`。
- 可选模型信息包括 `name`、`input`、`contextWindow`、`maxTokens`、`reasoning`、`headers`、`compat` 等。完整字段及 SDK 约束见 `src/config/model.ts`。
- 请求参数在 `review.agent.request` 中配置 `reasoning`、`temperature`、`cacheRetention`、`samplingParams`。模型能力与请求推理档位分别配置。
- 每批默认最多 20 轮、40 个工具调用、120 秒；总期限包括限流、模型和工具耗时。`maxTokens` 参与配额估算。
- `review.schema` 定义**单个结果项**，框架包装成 `{items: [...]}` 并严格校验；空数组有效。
- `postprocess` 的 `raw` 为全部成功批次的结果数组。使用对象/数组构造及 `$map`、`$filter`、`$unique`、`$sort`、`$fold`、`$get`、`$if`、`$with`、`$var`、`$fn`、`$evalfn`、`$eval`。
- 进度在 stderr，JSON 在 stdout，内部状态自动保存到 `.state/<id>`。

## 校验

在 SourceLens 项目目录调用 `loadTask`，加载用户指定路径，输出校验状态：

```sh
node --import tsx --input-type=module -e 'import { loadTask } from "./src/config.ts"; await loadTask(process.argv[1]); console.log("valid");' ./task.local.yaml
```

源码 API 以仓库实现为准：模块读取器位于 `src/config/`；`recall` 返回候选和覆盖报告；`compileTransform(task.postprocess)` 可使用模拟结果执行验证。
