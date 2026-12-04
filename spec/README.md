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
| 转译（Lean） | `backends/lean/{Translate,TaskIO,LeanTool}.cpp`、`Semantics.lean` | 生成定理被内核接受 ⇒ 该 claim 在 IR 语义下成立；未建模构造不产生结论 |
| 转译（TLA+） | `backends/tlc/{Model,Tla,Backend}.cpp` | 模型到 TLA+ 的保持：迁移/不变式/原子性/弱公平；`bounded_proved` 只覆盖声明范围 |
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

## 转译层：整条链的可信基座

上层每一层都假设"IR → 内核定理"这一步是忠实的。这一步不写规格，整条链的结论就
只依赖一个未声明的假设。转译层的命题分三类：

1. **参考语义（reference semantics）。** 为 `vv` 的每个操作在 C++ 里写一个可执行的
   解释器，作为"IR 语义"的唯一定义。没有它，"转译忠实"这句话无法陈述——只能凭直觉。
2. **逐构造的忠实性。** 对每个操作与每种控制流形状陈述：

   ```
   内核接受 ⟦claim⟧_Lean  ⇒  对解释器在声明域内的每个输入，claim 的条件求值为真
   ```

   它目前不可证（跨语言语义对应），所以同时要求两条可执行的替代证据：
   - **差分测试**：解释器与 Lean 定义在同一批输入上的结果必须一致（随机 + 边界）；
   - **反例复检**：每个 `violated` 的证人必须被内核重新检查过，这不仅证明反例，
     还顺带把转译在那些实例上验证了一次。
3. **缺口的保守性。** 这是可以真正做成命题的部分：

   ```
   proved ⇒ 该 claim 的每条可行路径上都没有未建模构造
   ```

   即"报 proved 就不能有沉默的缺口"。它约束的是路径枚举的完整性与缺口的传播规则，
   是转译层里最值得先写、也最可能证出来的命题。

TLA+ 侧同理，但对象不同：状态编码、迁移关系、原子性粒度、固定弱公平、以及
"`bounded_proved` 的结论仅覆盖 `bounds` 给出的范围"。

## 工作顺序

1. 等级代数（`strengthRank` 的排序与往返）——被 `gate` 与驱动共同依赖。
2. 判定（`gate` 的七条，已在 `tests/bootstrap/bootstrap.verify.cpp`）。
3. 证据生成、事实复用、协议、测试库、驱动：按调用链自下而上。
4. 顶层组合命题。

每一层完成后把对应文件登记到本表，并注明"已能证/未证"。
