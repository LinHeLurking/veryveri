# 验收对照表

`docs/DESIGN.md` §12 的每一行在下面指向一个当次会运行、并断言该行结果的检查。
本表由 `tests/e2e/acceptance-map.sh`（CTest `vv-acceptance-map`）核对：
表中引用的每个 CTest 名称必须已注册，引用的每个脚本必须存在且可执行，
因此表不会指向已删除或改名的检查。

| 设计 §12 行 | 由谁演示 | 观察到的结果 |
| --- | --- | --- |
| 双语 `withdraw` 把减法改成加法 | `vv-install-cmake`、`vv-install-python` | 正确实现通过；改掉实现后同一测试失败，报告点名失去证明的性质与位置 |
| 除零与出口守护并存 | `vv-runtime-checked`（`division` 子例）、Lean `division-domain` | 除零义务作为带位置的前提；正常返回的守护证据独立成立；该条件不会变成调用方义务或覆盖缺口 |
| 非负出口 `assert`：启用、捕获后返回负数、优化移除 | Python `test_caught.py`、`vv-cpp-guards` | 依次为 `proved`、`violated`（反例指向捕获分支）、`unknown`（定位"assert 被优化移除"） |
| 拒绝关闭账户前先扣款，再抛异常 | `vv-reject-state`、`vv-cpp-reject-state`、Python `tests/python/test_rejectstate.py` | 拒绝条款 `violated`，反例是扣款后的状态；先检查后扣款的变体 `proved`；引用参数无入口快照时 `unknown` |
| 矛盾的入口；无正常出口；求解超时 | `vv-contradiction`、Lean `no-normal-exit*`、超时用例 | 矛盾定位到关联条款并 `violated`；闭合为假的守护经内核接受 `vv_no_normal_exit` 后 `violated`；超时 `incomplete` |
| 一个性质经过四个分支 | `vv-branches`、`vv-callsites`、Lean `four-branch-*` | 每个分支一条 claim：能证的保留证明、失败分支各自给出内核检查过的反例、未知调用分支列出缺口 |
| A→B→C 组合（补证后自动获证 / 被调出反例） | `vv-composition`、`vv-retry`、Lean `summary-*` | 摘要被接受后调用方由摘要判定（记 `used theorem`）；被调出反例时调用方不继承任何结论 |
| 有界依赖只覆盖金额 0..100 | `vv-bounded-scope`、`vv-bounds` | 域外不继承（`unknown` 并说明范围），域内按降级预算判定 |
| 自举：目标 `proved`、实际 `runtime_checked`、依赖间接 unsafe | `vv-bootstrap`、`vv-downgrade-trust`、`vv-dependencies`、`vv-declaration`、`vv-trust` | 自举只 include 头文件，前端经项目编译数据库跟进生产 TU；排序性质与 `gate` 的两条符号契约全部 `proved`，`gate` 中遍历 `trustedScopes` 的搜索型循环降为 `vv.any`、不再留下缺口（测试要求日志无缺口且模块中确有 `vv.any`）；预算 1 时目标 `proved` 只达 `runtime_checked` 被报不足、预算 2 才接受；声明本身无等级、风险路径指回其源码；策略拒绝未审计依赖 |
| 账本初始余额为负 | `vv-tlc-acceptance`（`ledger_negative`） | 零步反例，轨迹只有初态，未执行任何操作 |
| 初始余额 `(1, 0)`，检查余额总和 | `vv-tlc-acceptance`（`ledger`、`ledger_split`） | 两个原子操作时在扣款后出现中间反例；`transfer` 单步时在原子边界上守恒 |
| 请求入队后 `finish` 持续就绪，执行后设置 `done` | `vv-tlc-acceptance`（`request`） | 固定弱公平下 `bounded_proved`，报告检查范围 |
| 接受请求后漏掉入队，或 `finish` 出队后漏设 `done` | `vv-tlc-acceptance`（`request_missing_done`） | 循环反例，轨迹保留循环部分 |

## 设计之外的固定护栏

这些检查不属于 §12 的某一行，但它们保证上面每一行的结论不会被悄悄削弱：

| 检查 | 作用 |
| --- | --- |
| `vv-ir-roundtrip`、`vv-ir-invalid-*` | 共享 IR 可打印、可校验；每种非法形状都被验证器拒绝 |
| `vv-protocol`、`vv-evidence`、`vv-proofs` | 任务结果协议、门控规则、已发布事实与冲突拒绝 |
| `vv-guards`、`vv-preconditions` | `runtime_checked` 的守护证据与矛盾入口判定 |
| `vv-cpp-withdraw` …`vv-cpp-strings` | C++ 前端逐构造的降级结果与缺口位置 |
| `vv-tlc-integration`、`vv-model-e2e` | 模型路径经由驱动到达 TLC，报告保留范围与前提 |
