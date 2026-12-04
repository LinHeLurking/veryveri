# 待补命题清单

记录**哪些操作与函数需要命题**，以及每个命题属于哪一类。状态只有三种：已写、待写、
不写（并说明理由）。这份表是工作的唯一清单，新增操作或函数时必须同步。

## 怎么保持这份表是最新的

方言操作从 `.td` 生成，不靠人记：

```sh
grep -oE 'VeryVeri_Op<"[a-z_.]+"' core/ir/VeryVeriOps.td \
  | sed 's/VeryVeri_Op<"/vv./; s/"$//' | sort | diff - <(sed -n '/^## 操作/,/^## /p' spec/COVERAGE.md | grep -oE '`vv\.[a-z_.]+`' | tr -d '`' | sort -u)
```

表里列的是当前 `.td` 里能直接看到的操作；若要把它当门槛（新增操作没写命题就失败），
应当把上面的命令做成 CTest，而不是靠评审。

## 操作

| 操作 | 需要什么命题 | 状态 |
| --- | --- | --- |
| `vv.require` | L1 结构保持（前提项 = 条件表达式的转译）；G1 前提必须作为假设出现在结论里，不能被丢弃 | 待写 |
| `vv.ensure` | L1；G1 观察点若有未建模构造，claim 不得为 `proved` | 待写 |
| `vv.assume` | L1：假定为假的路径必须被排除，而不是被假设成真 | 待写 |
| `vv.observe` | L1：观察点只影响定位，不改变条件语义 | 待写 |
| `vv.call` | L1：内联或摘要二选一，且选择规则确定（L4）；被调函数契约替换后参数与结果绑定正确 | 待写 |
| `vv.opaque_call` | L2：只能产生缺口，绝不产生可证项 | 待写 |
| `vv.unsupported` | L2/G1：所在 claim 不得 `proved` | 待写 |
| `vv.fold` | L1：译为 `List.foldl`；累加器类型一致；空序列取初值（已有用例，命题未写） | 待写 |
| `vv.any` | L1：译为 `List.any`；空序列为假；退出边条件 = 谓词为真 | 待写 |
| `vv.quantify` | L1：全称/存在量词各自的真值条件 | 待写 |
| `vv.trust_scope` | L1：声明本身不产生强度（与 `isUnsafe` 一致）；审计状态原样传出 | 待写 |
| `vv.yield` | L1：作为区域终结符，值类型与区域结果类型一致 | 待写 |
| `vv.model` | T1–T4：状态模式、初始状态、操作集合、不变式/时序归类、`bounds` 落配置 | 待写 |
| `vv.init` | T1：有且只有一个初始状态来源 | 待写 |
| `vv.operation` | T1：每个操作恰好一个迁移动作 | 待写 |
| `vv.env_action` | T1/T3：环境动作单独成动作；公平性不含环境动作 | 待写 |
| `vv.invariant` | T2：落在 INVARIANT 而非 PROPERTY | 待写 |
| `vv.temporal` | T2/T3：落在 PROPERTY 且带固定弱公平 | 待写 |

> 方言里还有算术、比较、序列、字符串、记录、快照等操作（`vv.add`、`vv.cmp`、
> `vv.seq.append`、`vv.string.concat`、`vv.field`、`vv.construct`、`vv.snapshot`、
> `vv.old`、`vv.guard`、`vv.len`、`vv.index`、`vv.range` 等），它们同样各需一条 L1
> 方程。这些定义不在上一条命令覆盖的范围内（`veryveri-opt --help` 与
> `VeryVeriOps.td` 的定义方式不同），补齐时要先确认清单无遗漏。

## 函数

| 函数 | 层 | 需要什么命题 | 状态 |
| --- | --- | --- | --- |
| `strengthRank` | 等级代数 | 排序（proved > bounded > runtime）、`unsafe` 与 `none` 均为 0、全域定义 | 待写 |
| `levelFromString` / `toString` | 等级代数 | 合法输入往返一致；非法输入返回空 | 待写 |
| `isUnsafe` | 等级代数 | 等价于"等级属于 two unsafe levels" | 待写 |
| `gate` | 判定 | S1、S2、S3、S4、S5、S7、S6（已写七条，见 `tests/bootstrap/bootstrap.verify.cpp`） | **已写** |
| `describe` | 判定 | 返回文本与等级一一对应 | 不写（只影响报告文字） |
| `analyzeRuntimeGuards` | 证据生成 | 确认成立 ⇒ 存在守护且条件不弱于条款；否则必须给缺口 | 待写 |
| `checkPreconditions` | 证据生成 | 矛盾被判定 ⇒ `violated` 且定位到相关条款 | 待写 |
| `TheoremIndex::publish/lookup` | 事实复用 | 只发布已接受事实；矛盾对必须被拒绝并指出双方 | 待写 |
| `parseBounds` / `covers` | 事实复用 | 解析只认声明形状；`covers` 是"区间包含"的偏序 | 待写 |
| `analyzeCallSites` | 事实复用 | 前提替换正确；保证按调用顺序累加；字面量按值比较 | 待写 |
| `Task`/`Result` 序列化 | 协议 | 往返一致；未知字段忽略；`bounds` 只在 `bounded_proved` 出现 | 待写 |
| `require`/`ensure`/`ensureOnReject` | 测试库 | 注册一条 claim 恰一次；位置与文本随 claim 传递 | 待写 |
| `run` | 测试库 | 判定与报告字段一致；`unknown`/`violated` 使退出码非零 | 待写 |
| 依赖解析 / 摘要发布 / 重试 | 驱动 | 降级沿链累计取最弱；只发布已接受摘要；重试不得放宽结论 | 待写 |
| `translateOp`（逐操作） | 转译 Lean | L1 结构保持，逐操作一条方程 | 待写 |
| `translateOp` 定义域 | 转译 Lean | L2 覆盖集合 = 声明支持集合 | 待写 |
| 生成器整体 | 转译 Lean | L3 良构（可解析、无悬空变量）、L4 确定性 | 待写 |
| `TaskIO` 读写 | 转译 Lean | L5 协议往返 | 待写 |
| `Model`/`Tla` 生成 | 转译 TLA+ | T1–T5 | 待写 |
| 缺口传播 | 跨层 | G1：`proved` ⇒ 可行路径上无未建模构造 | 待写 |
| `runVerify`（`main` 的包装） | 顶层 | 报告结论由各层规格与 S1+G1 支撑 | 待写 |

## 不写命题的地方（需要理由）

| 对象 | 理由 |
| --- | --- |
| `describe`、`toString` | 只影响报告文字，不参与任何判定 |
| JSON 读写细节、文件系统、进程执行 | 不在逻辑片段内；其失败必须以 `tool_error` 暴露，不允许变成判定 |
| LLVM/Clang API 调用 | 属于外部库语义，超出本工具的规格范围 |
