---
name: sourcelens-task-authoring
description: 当用户要求为 SourceLens 创建、修订或优化源码自动化任务 YAML 时使用；指导代码调研、精确 AST 召回、Agent 核验及确定性后处理配置。
---

# SourceLens 任务编写

目标：通过一个任务 YAML，让跨目录、跨语言的代码自动化任务能够执行、验证和复用。

## 工作流程

1. 确认输入仓库、分析目标、结果结构、模型服务和执行预算。区分“每片文档数”与“总片数”；关键需求含糊时先询问。
2. 阅读输入项目的规范和相关代码，追踪类型、调用方、别名、配置与生成脚本。以真实使用链设计召回，从名称入口继续追踪实际访问。
3. 阅读 [配置参考](configuration.md)，编写**单个 YAML**，顶层为 `version`、`id`、`recall`、`review`、`postprocess`。各阶段在同一文件内分模块组织，不拆成阶段文件。
4. 按 [召回与核验指南](recall-review.md) 构建规则和 prompt。先验证召回范围，按用户授权执行模型推理；仅要求编写配置时不执行推理。
5. 通过项目的 `loadTask` 校验 YAML；用模拟 submit 项验证 postprocess。检查候选数量和关键入口，补充间接消费者覆盖与精确过滤测试。
6. 告知明确的启动命令：`npm start task.yaml > result.json`。跳过缓存使用 `npm start task.yaml -- --no-cache > result.json`。运行时显式传入 YAML，不假设默认文件。

## 编写原则

- 使用已确认的模型地址、模型 ID、能力和预算，按实际元数据配置完整模型信息。
- 密钥直接通过 `review.agent.model.apiKey` 内嵌。示例使用占位值；真实密钥不展示、不提交，保存在 Git 忽略的本地文件中，私有配置使用 `*.local.yaml`。
- 结果 Schema 包含后处理真正需要的字段；文件、行号和证据用于核验过程。
- submit 的包装和调用协议由框架系统提示词与工具 Schema 提供；用户 prompt 专注业务任务。
- 每批完整保留多轮消息和工具结果，不提供 compact，不压缩或自动裁剪上下文。通过精确规则、小批次和按需读取控制成本。
- 根据实际证据说明验证范围、覆盖情况及具体阻碍，不宣称未经证明的完整覆盖。

## 完成检查

- YAML 可加载，输入路径相对 YAML 正确解析，规则和来源 ID 唯一。
- 召回命中已知消费入口及必要定义，使用精确调用与赋值结构限制范围。
- prompt 有具体步骤、补读边界、完成条件和阻碍处理。
- submit 单项 Schema 与 postprocess 字段一致，允许 `items: []`。
- 模拟结果能生成目标 JSON；修改代码时运行 typecheck、lint、测试和构建。
