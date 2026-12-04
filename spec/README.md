# 实现本身的规格

`spec/` 存放对**仓库实现本身**的规格：每个有语义分量的函数一组命题，全部用
`V_REQUIRE` / `V_ENSURE` 写在验证文件里，不侵入生产代码。

规则：

1. **命题先行，证明后行。** 一个函数的规格写完之后才谈能不能证；不能证就报缺口，
   不把命题削弱成能通过的形状。
2. **命题陈述的是关系，不是样例。** 参数是符号值，命题对满足 `require` 的所有输入成立。
3. **顶层可组合。** 规格要写成能沿调用链复合的形式，使得 `spec/program.verify.cpp`
   的顶层命题只需要各层规格成立，不需要重新分析实现。

## 分层与责任

| 层 | 文件 | 规格承载 |
| --- | --- | --- |
| 等级代数 | `core/verification/Task.cpp` | `strengthRank`、`levelFromString`、`toString`：排序、往返、`unsafe` 不参与排序 |
| 判定 | `core/evidence/Evidence.cpp` | `gate`、`isUnsafe`、`describe`：接受/拒绝/降级/信任策略 |
| 证据生成 | `core/analysis/{Guards,Preconditions}.cpp` | 守护确认与矛盾入口：`runtime_checked` 何时成立、`violated` 何时成立 |
| 事实复用 | `core/proofs/{TheoremIndex,DomainBounds,CallSites}.cpp` | 发布的事实不矛盾、范围只在声明域内继承、调用点前提替换 |
| 协议 | `core/verification/{Task,Result}.cpp` | 任务/结果序列化往返、等级与信任分离、`bounds` 只在有界结论出现 |
| 测试库 | `lib/verification.cpp` | `require`/`ensure`/`run`：一条 claim 的注册与判定，报告字段与判定一致 |
| 驱动 | `tools/veryveri-verify/main.cpp` | 依赖链降级、摘要发布与重试、报告与各层判定一致 |
| 顶层 | `spec/program.verify.cpp` | 若报告把某程序判为 `satisfied`，则该程序的性质确实由证据与预算支撑 |

## 顶层命题

```
Program p; Report r = verify(p);
V_REQUIRE(every claim in r is as the layers above describe);
V_ENSURE(r.verdict == Verified  =>  for each claim c in p, c.holds  =>  ... );
```

具体写成：**报告是可信的**，即

- 报告里每个 `satisfied` 的 claim，其证据等级与目标等级之差不超过预算（S1）；
- 报告里每个 `violated` 的 claim 带一个具体反例或一个被拒绝的入口；
- 报告里 `unknown` / `incomplete` 的 claim 不被当作通过；
- 报告的结论只依赖上面各层规格所断言的输入输出关系，不依赖未写规格的实现细节。

## 工作顺序

1. 等级代数（`strengthRank` 的排序与往返）——被 `gate` 与驱动共同依赖。
2. 判定（`gate` 的七条，已在 `tests/bootstrap/bootstrap.verify.cpp`）。
3. 证据生成、事实复用、协议、测试库、驱动：按调用链自下而上。
4. 顶层组合命题。

每一层完成后把对应文件登记到本表，并注明"已能证/未证"。
