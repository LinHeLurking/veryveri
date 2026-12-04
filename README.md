# VeryVeri

VeryVeri 在项目原有的测试流程里验证生产代码：开发者在测试文件旁声明性质，工具把测试和生产函数降到同一份 MLIR，按性质生成证明义务，交给 Lean 4 内核或 TLA+/TLC 检查，最后按断言返回证明、反例或未决条件。首版面向 C++ 和 Python。

验证路径固定为：**测试与生产源码 → 共享 MLIR → 逐断言义务或有限状态模型 → Lean 或 TLC → 测试报告**。测试体不会被导入或执行，工具只读源码。

## 目录

| 路径 | 内容 |
| --- | --- |
| `core/ir/` | `vv` 方言：共享类型与操作，两个前端唯一的操作定义 |
| `core/verification/` | 任务与结果协议（JSON），后端进程边界 |
| `core/evidence/` | 证据组合与门控：强度与信任分开判定 |
| `lib/`、`include/veryveri/` | C++ 验证测试库与注册宏 |
| `frontends/cpp/` | Clang 前端：编译数据库、性质提取、降到共享 IR |
| `frontends/python/` | Python AST 前端与 pytest 插件 |
| `backends/lean/` | Lean 4 后端：内核接受的定理才记为 `proved` |
| `backends/tlc/` | TLC 后端：有限状态模型、固定弱公平 |
| `tools/veryveri-opt` | 共享 IR 的解析、校验与回显 |
| `tools/veryveri-verify` | 驱动：每个观察点一条任务，按种类分派后端，生成报告 |

## 构建

工具链固定在 `toolchain.env`（LLVM/MLIR/Clang 20.1.0）。`scripts/configure.sh` 按该版本配置，`ninja -C build` 构建。首次需要构建工具链时使用 `scripts/setup-toolchain.sh`（源码构建，写入 `LLVM_PREFIX`）。

```sh
./scripts/configure.sh
ninja -C build -j 16
ctest --test-dir build --output-on-failure
```

Lean 4.36.0 与 Java 17 用于两个后端；TLC 使用 `.tools/tla2tools.jar`（`scripts/setup.sh` 校验并安装）。

## C++

```cpp
#include "ledger.h"
#include <veryveri/verification.h>

V_VERIFY_PROPERTY("withdraw debits an active account", (Account account, int amount)) {
  V_REQUIRE(account.active);
  Account result = withdraw(account, amount);
  V_ENSURE(result.balance == account.balance - amount);
}

int main(int argc, char **argv) { return veryveri::run(argc, argv); }
```

测试体照常编译真实类型；运行时库把注册的翻译单元交给前端，前端用编译数据库解析参数并降低到共享 IR，核心逐条检查并打印结果。退出码 0 表示全部成立（含预算内降级），1 表示有断言未成立，2 表示这次运行本身失败——缺前端、模块不可解析或缺报告都不会被当成程序性质。

检查器是命令：`VERYVERI_FRONTEND` 指向前端，`VERYVERI_VERIFY` 指向驱动并可带参数，例如

```sh
VERYVERI_VERIFY="veryveri-verify --logic-backend veryveri-lean --temporal-backend veryveri-tlc"
```

## Python

```python
from ledger import withdraw
from veryveri import v

@v.property("withdraw debits exactly the amount")
def withdraw_spec(balance: int, amount: int):
    v.require(0 <= amount <= balance)
    result = withdraw(balance, amount)
    v.ensure(result == balance - amount)
```

`pip install <repo>` 同时安装声明接口和 pytest 插件。插件在导入验证文件之前接管收集，静态解析性质及生产依赖，把每条性质注册为测试项；同一次运行中的普通 pytest 用例沿用原有流程。

## 验证等级与门控

```text
proved > bounded_proved > runtime_checked
```

- `proved`：Lean 内核在本次运行中接受该目标的证明；
- `bounded_proved`：TLC 在声明的有限模型上完成检查；
- `runtime_checked`：源码在受支持路径上有生效的 `require`／`ensure` 守护——由 `core/analysis` 静态确认守护存在、位置正确、条件不弱于条款、失败确实拒绝，且没有未建模路径。

`unsafe` 不参与排序：它表示由人承担信任，门控分别判断强度与信任。有效等级取该断言自身结果与其实际使用依赖的最小值，降级沿依赖链累计。`unknown` 与 `violated` 一律使测试失败。

报告逐条列出目标等级、实际有效等级、门控结果、适用范围、操作原子性等前提、剩余义务与反例。模型结果始终附带原子性前提与固定弱公平说明。

## 当前覆盖

已支持：

- **语言构造**：整数与布尔算术、比较与短路（`&&`/`and`、`||`/`or`、`!`/`not`）、三元式、分支、记录字段与构造、`std::vector`/列表作为值序列（`seq.empty`/`append`/`len`/`index`/`range`/`fold`）、`old(...)` 快照、`require`/`ensure`（含 `on reject`）、跨函数与跨翻译单元调用。
- **证据来源**：Lean 内核证明（含逐路径结论与调用点摘要复用）、TLC 有限模型、源码守护的 `runtime_checked`、显式 `unsafe` 声明、矛盾入口条款的直接 `violated`、`Never`（无正常出口）。
- **组合与门控**：已证摘要作为调用点前提（前提不成立时不假设、退回内联并说明）、降级沿依赖链累计、有界结论只在声明的范围内继承、信任边界按审计状态门控。

循环按形状分别处理，而不是一律当作缺口：

- **搜索型循环**（提前退出、迭代之间不携带状态）降为 `vv.any`，退出分支上的写入属于走上该分支的那条路径，因此不需要不变量。`gate()` 里遍历 `trustedScopes` 的循环就是这个形状。
- **单累加器、无提前退出**降为 `vv.fold`；在符号序列上以断言自身为候选不变量做归纳——基础与保持两步都交给内核，失败则该 claim 为 `unknown` 并在 fold 处定位，绝不会无证人地判 `violated`。
- **其余循环**（多个携带值、继续路径上有副作用、退出依赖被循环改写的状态）仍是带位置的缺口。

未支持即显式缺口，不会静默通过：上述第三类循环、符号 `vv.range`、集合/映射/option/bytes、浮点特殊值、指针与别名、模板与动态分派、`try` 中未被建模的形态、语句内部既非入口也非出口的断言。

验收：`docs/acceptance.md` 把设计 §12 的每一行映射到当次会运行的检查，`tests/e2e/acceptance-map.sh`（CTest `vv-acceptance-map`）核对映射不指向不存在的检查。

自举：`tests/e2e/bootstrap-check.sh` 用本仓库自己的前端与后端检查 `core/` 的真实 C++ 代码，并要求缺口定位到具体构造；`tests/e2e/install-check.sh` 与 `tests/e2e/install-python-check.sh` 验证安装后的下游工程能跑通、且修改实现后同一测试失败。
