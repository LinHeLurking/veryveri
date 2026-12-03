# 用原生测试验证生产函数

在仓库根目录完成 `npm ci`、`npm run setup:tools` 和 `npm run setup:lean` 后，可直接运行下列示例。Lean 安装命令需要本机已有 elan。`veryveri test` 接受测试文件或目录，目录发现读取 AST；生产模块通过真实导入加入分析。原有注释契约继续使用 `veryveri check`。

## 一个断言的完整路径

[TS 测试](../examples/properties/ts/ids.test.ts) 从生产模块导入 `uniqueIds`。测试对输入取快照，调用真实函数，将返回的布尔值与对快照逐对比较 ID 的结果做严格相等检查。[Python 测试](../examples/properties/python/unique_ids.verify.py) 用装饰器、类型标注和生成器表达同一性质。无论判定返回真还是假，都有一个应验证的结果。

```sh
node dist/cli.js test examples/properties/ts examples/properties/python --out .veryveri/ids
node dist/cli.js show .veryveri/ids/report.json --claim 'uniqueIds matches pairwise comparison'
```

在 `show` 的 `lean_property` 行中，`artifact` 指向可读的 Lean 定理，`checker result` 指向自包含的 JSON 归档。把该 JSON 复制到装有同一版本 VeryVeri 与 Lean 的环境即可重放。`--current` 额外核验归档记录的原工作区源码，适合在修改实现后检查旧证明是否仍适用。

```sh
node dist/cli.js replay path/to/lean-replay.json
node dist/cli.js replay path/to/lean-replay.json --current
```

归档包含测试与依赖源码、函数及断言 IR、源位置、定理、用到的子定理和内核结果。重放重新生成 Lean 输入，固定 Lean 4.36.0 的工具链与提交，检查 `#print axioms` 输出。允许的基础公理为 `propext`、`Quot.sound`、`Classical.choice`，实际用到的子集在结果的 `axioms` 字段中。未完成的证明、归档不一致或检查器超时均不能给出 `proved`。

## 前端和证据

每条 `v.property` 注册包含类型化形参和按执行顺序排列的步骤。`v.require` 筛选输入，`v.snapshot` 在调用位置复制值，每个 `v.ensure` 产生一个带前缀和源码坐标的目标。来自生产函数的 `assert`、`raise`、`throw` 和普通返回保留宿主含义。TS 使用编译器符号解析，Python 检查 AST、模块导入和词法绑定。跨文件函数以源码身份链接。两个入口共用函数、语句、表达式和源位置表示。[IR 定义](../src/properties/ir.ts)

报告中的 `ir_artifact` 指向 `format = veryveri.tests`、`version = 1` 的文档，列出每个入口的注册、生产函数、断言和前缀、源文件摘要，以及时序证据的入口和归档。每条证据的 `source_origin` 指向目标，`source_map` 记录相关源码，`dependencies` 和 `dependency_scopes` 记录实际使用的结论和调用点范围。`backend_artifact` 和 `backend_result_artifact` 相对于报告目录。报告的 `artifacts` 可用来逐件校验 SHA-256。

| 要回答的问题 | 在报告中查看 |
| --- | --- |
| 这个输入实际通过或失败了吗？ | `host_examples` 或 `host_replay` 给出到达断言的计数与具体失败输入。样例通过时 `own_level` 为空。 |
| 声明的有限域跑完了吗？ | `host_finite` 的 `bounds` 包含元组数和遍历输入的摘要。`explored_states_or_depth` 分别记录通过、失败、被筛除、异常和跳过。 |
| 返回值的性质在什么路径上成立？ | Z3 的 `property_assertion` 保存路径条件、SMT 查询及检查器结果。`call_scope` 记录当前实参相对于已有子性质输入域的判定。 |
| 这个断言有正常执行能到达吗？ | Z3 单列输入域不可满足、正常执行不可达、异常出口和未覆盖分支。Lean 的集合证明同时检查前缀可达性。 |
| 这个调用依赖哪个判断？ | `runtime_guard` 可降低使用该守卫的证据等级。Lean 调用方的依赖可展开到被调函数的内核定理。 |

数组、列表和记录的符号验证限于报告所列值域。TS 的密集数组、自有数据字段、原生 `Set`/`Map` 和字符串键按该域解释。Python 的列表、字典、集合与支持的记录类型按 Python 相等语义解释。TS `number` 和 `bigint` 有不同表示，Python 比较链保留短路和中间操作数求值次序。重载相等、代理、动态查找、未解析调用和有副作用的初始化可能形成未覆盖路径。

宿主执行假定受信任、同步且确定性的模块。TS 宿主和属性前端在解析相对 `.js`、`.mjs` 导入时优先选取相邻的 `.ts`、`.mts` 源文件，即使目录里也有已编译的 JavaScript。`examples`、`finite` 的每项都是按形参顺序排列的参数元组。宿主逐次复制参数，TS 快照支持普通记录与数组，Python 快照使用 `deepcopy`。Python 属性执行可通过 `VERYVERI_PYTHON` 选择 CPython 3.11+。有限枚举受 `max_states` 与 `timeout_ms` 限制。仅指定 `--mode symbolic` 时不会启动具体测试回调。

## 可复现的验收场景

| 场景 | 运行或观察 |
| --- | --- |
| 唯一性、调用方、表键 | [双语 CLI 验收](../tests/acceptance/properties.test.mjs) 验证 ID 集合与逐对不等的等价、仅在判断为真时交付，以及按 ID 覆写的表。将键加上下标、忽略返回值或改成按位置建表，真实宿主均能给出重复 ID。 |
| 标量与调用范围 | [Z3 回归](../tests/property-z3.test.mjs) 核对有界调用、域外调用、混合域、异常及运行时守卫的证据与实参。 |
| 依赖图自举 | [四个原生测试](../examples/properties/evidence/README.md) 分别枚举 2,592 个配置。Lean 证明拓扑编号 DAG 的等级归纳定理，报告列出实际 DFS、策略、信任路径与输出顺序四项尚待建立的精化义务。 |
| 请求最终完成 | [Python 模型](../examples/properties/models/request.verify.py) 从操作源码生成 TLC 模型。漏掉入队后，循环中请求从未排队；删除 `finish` 的弱公平性后，循环中有已排队且可一直等待的请求。 |
| 转账中间状态 | [TS 模型](../examples/properties/models/transfer.verify.ts) 暴露扣款已发生、入账尚未发生的状态。显式 `atomic: true` 将观察限制在整个操作边界，记录的假设随之变化。 |
| 同一会话的两次提交 | [Promise 调度模型](../examples/properties/session/README.md) 从真实 `Z3Session.run` 和请求清理回调生成有限调度图，检查提交重叠与活动请求互斥。报告列出成功响应、两个调用和一条会话等环境条件。 |

```sh
node dist/cli.js test examples/properties/models/request.verify.py --out .veryveri/request
node dist/cli.js test examples/properties/models/transfer.verify.ts --out .veryveri/transfer
node dist/cli.js test examples/properties/session --out .veryveri/session
node dist/cli.js test examples/properties/evidence --mode finite --out .veryveri/dag
npm test
npm run acceptance
```

转账示例默认暴露中间状态，命令退出码为 1，其余示例的证据可通过各自报告的 `show` 命令查看。