# 渐进式验证 Lint 设计文档

当前验证路径是 **源码与 DSL → IR → 验证条件或有限状态模型 → 后端结果 → 证据组合与报告**。

- Python 和 TypeScript 前端解析语法、解析导入并记录类型、控制流、断言及源码位置。无法表达的语义随 IR 传递到诊断。
- 分析器在 IR 上推导路径条件、调用依赖和状态转移。守护检查识别实际生效的生产断言或异常分支，Lean 4 检查逻辑目标，TLC 检查 TLA+ 模型。
- 证据组合使用后端结果和实际依赖计算有效等级，保留输入域、信任假设和缺口。报告展示计算结果与对应制品。新增性质通过 DSL 表达；缺少通用语义时该性质保持 `unknown`。

当前入口、证据语义和验收命令见[原生测试设计与使用](native-properties.md)。下文保留初始静态检查入口的设计与验收背景。文中 SMT、Z3 和 Quint 相关章节记录历史方案；当前构建、安装和自举使用 Lean 4 与 TLA+/TLC。

## 项目愿景

本项目交付的不是“把整个代码库变成形式化证明”的流程，而是一条低摩擦的错误发现路径：

> 自动理解普通 Python 与 TypeScript 代码，尽可能提取可分析切片；用形式化工具提前发现错误；允许逐函数、逐条性质增强保障；对模型范围、运行时覆盖和外部假设保持诚实。

开发者默认只需关注源码、类型和少量契约。IR、后端模型和证据组合均由工具维护，只有关键函数的严格门控和高价值反例需要进入日常开发决策。

## 1. 文档定位

本文描述一个面向现有 Python 与 TypeScript 代码库的渐进式验证 Lint。它从普通代码、类型标注和少量可选契约中提取可分析模型，调用 SMT、Quint／TLA+、Lean4 等工具，尽力提前发现实现错误。

本项目不是一套要求全量迁移的形式化开发流程，也不承诺对完整 Python、TypeScript、运行时及第三方依赖做端到端正确性证明。后端可以对提取模型给出真实的形式化结论，但工程报告必须同时说明模型覆盖范围、抽象误差和剩余假设。

核心使用体验应接近普通 Linter：默认低噪音，逐步采用，优先交付可操作的反例，而不是要求开发者理解证明语言或维护独立模型。

## 2. 目标与非目标

### 2.1 目标

1. **零契约起步**：尽可能利用现有类型、代码结构、断言和运行时信息开展分析。
2. **逐函数采用**：未标注代码不受影响，开发者可以给少数重要函数增加契约。
3. **按需加强**：同一函数可以从运行时检查逐步升级到有界检查或模型上的一般性证明。
4. **多粒度验证**：函数契约、文件级不变量、模块状态机和系统时序性质都是独立验证目标。
5. **自动派生类型**：IR 中的 ADT 尽量从 Python type hint 和 TypeScript 类型标注自动翻译。
6. **后端可替换**：源码契约不绑定 TLA+、Lean4 或某个求解器。
7. **优先可操作反例**：给出源码位置、具体输入、执行路径和模型假设；模型反例直接记为 `violated`，不设置人工确认前置状态。
8. **诚实呈现保障**：区分未发现反例、模型证明、运行时守护和外部假设，不将分析覆盖不足包装成实现正确。

### 2.2 非目标

1. 不形式化完整 Python 或 TypeScript 语言语义。
2. 不要求所有函数、文件和第三方库都具有契约。
3. 不自动穿透第三方包、C 扩展、原生 Addon 或外部服务实现。
4. 不保证任意函数都能自动翻译或自动证明。
5. 不以消除所有未知行为为前提，也不将未分析代码默认视为可信。
6. 不在源码中维护自动生成的 IR、TLA+、Lean4 或 SMT 文件。
7. 不把模型反例的自动重放作为核心能力或 `violated` 判定前提。

## 3. 核心设计原则

### 3.1 源码是唯一实现，IR 自动生成

开发者维护函数、类型和少量契约。IR 是带源码映射的内部产物，随函数体、类型、契约或依赖变化自动失效和重建。

### 3.2 验证意图与实际证据分离

开发者在契约旁声明希望达到的分析等级。工具计算实际证据，并依据统一降级预算决定门控是否通过。实际证据不会因为门控允许降级而被改写成更高等级。

### 3.3 局部信息优先，全局配置只提供默认值

验证等级跟随函数契约，避免函数改名或移动后维护一份逐函数路径清单。项目配置提供降级预算、资源和有限模型边界、目标运行环境、调度与信任策略的默认值。报告标明目标实际采用的配置。

### 3.4 包装器是推荐，不是强制

重复使用的第三方契约适合集中在包装器或侧车规约中；一次性特殊调用允许在调用点局部标注。局部假设只作用于当前调用，不自动提升为整个第三方函数的全局契约。

### 3.5 不完整分析仍可有价值

无法翻译整个函数时，可以分析可支持切片、已有断言、部分路径或局部契约。覆盖不足必须被记录，但不应阻碍其他函数获得结果。

## 4. 开发者使用模型

### 4.1 Python：从类型和局部契约开始

```python
from dataclasses import dataclass, replace
from typing import Literal

@dataclass(frozen=True)
class Account:
    balance: int
    status: Literal["active", "closed"]


def withdraw(account: Account, amount: int) -> Account:
    """
    @contract
    verify: bounded_proved

    require account.status == "active"
    require 0 <= amount <= account.balance
    ensure result.balance == account.balance - amount
    ensure result.status == account.status
    """
    return replace(account, balance=account.balance - amount)
```

开发者没有声明 IR 类型。工具自动将 `Account` 提取为记录，将 `status` 提取为有限构造子，将 Python `int` 提取为数学整数。

`verify: bounded_proved` 表示希望由 TLC 对从源码生成的 TLA+ 有限状态模型检查相应性质，范围包括初态、转移关系、状态域和环境假设。

### 4.2 TypeScript：使用现有类型表达相同意图

```typescript
type Account = Readonly<{
  balance: bigint;
  status: "active" | "closed";
}>;

/**
 * @contract
 * verify: bounded_proved
 *
 * require account.status === "active"
 * require 0n <= amount && amount <= account.balance
 * ensure result.balance === account.balance - amount
 * ensure result.status === account.status
 */
function withdraw(account: Account, amount: bigint): Account {
  return {
    ...account,
    balance: account.balance - amount,
  };
}
```

这里使用 `bigint`，使余额和金额可以自然映射到 IR 的数学整数。TypeScript `number` 具有 IEEE 754 语义，第一版不应直接映射为数学整数或实数。

Python docstring 与 TypeScript 块注释使用相同的契约概念和后端无关语义，只有表达式词法遵循各自宿主语言的可支持子集。

### 4.3 运行时检查：静态确认源码守护

`runtime_checked` 不表示工具自动包装函数，而表示工具通过 AST 和控制流分析，确认当前约束在适用的入口或出口有源码守护。契约注释本身不算检查，只有实际执行的守护代码才算。

Python 示例：

```python
def legacy_quote(cost: int, rate: int) -> int:
    """
    @contract
    verify: runtime_checked

    require cost >= 0
    require rate >= 0
    ensure result >= 0
    """
    if cost < 0 or rate < 0:
        raise ValueError("require failed")

    result = cost * rate // 100
    if result < 0:
        raise RuntimeError("ensure failed")
    return result
```

TypeScript 示例：

```typescript
/**
 * @contract
 * verify: runtime_checked
 *
 * require cost >= 0n
 * require rate >= 0n
 * ensure result >= 0n
 */
function legacyQuote(cost: bigint, rate: bigint): bigint {
  if (cost < 0n || rate < 0n) {
    throw new RangeError("require failed");
  }

  const result = (cost * rate) / 100n;
  if (result < 0n) {
    throw new Error("ensure failed");
  }
  return result;
}
```

对每条约束，先选定适用的入口或出口，再检查对应的覆盖、语义和共同的失败行为要求：

1. **入口覆盖**：在参数进入主体计算或产生可观察副作用之前，每条受支持路径都必须经过前置条件守护；
2. **入口语义**：若守护允许继续执行的条件为 `C_entry`，必须确认 `C_entry ⇒ require`。检查可以与契约相同或更强，不能更弱；
3. **出口覆盖**：每条受支持的正常返回路径都必须在结果产生后、返回调用方之前经过后置条件守护；多个 `return` 可以分别检查，也可以汇入统一出口；
4. **出口语义**：若守护允许返回的条件为 `C_exit`，必须确认 `C_exit ⇒ ensure`。`old(...)` 所需的快照必须在入口实际保存；
5. **失败行为**：检查失败必须抛出异常、拒绝结果或进入明确的安全处理；仅记录日志并继续执行不合格；
6. **检查纯度与相邻性**：检查表达式必须无副作用，后置条件检查到实际返回之间不能再发生影响契约的修改；
7. **路径完整性**：无法分析的分支、动态跳转、异常出口或其他绕过方式必须形成覆盖缺口，不能因发现一个 `assert` 就授予 `runtime_checked`。

因此实现上是“**AST 识别＋控制流路径检查＋契约条件匹配**”，而不是单纯的语法模式搜索。条件匹配可以先做语法归一化，必要时使用类型推导或 SMT 证明蕴含；无法确认时保持未知。

该等级证明的是**守护存在、位置正确且覆盖受支持路径**，不是函数体天然满足契约。通过已分析入口的执行若违反前置条件或正常返回后置条件，应被拒绝或安全处理；它仍不证明函数一定成功返回，也不默认保证异常路径、终止性或未纳入范围的动态调用。

Python 默认按启用 `assert` 的目标环境分析，允许配置关闭（对应优化模式）。关闭时必须从控制流移除断言及其条件带来的路径事实。断言拦住坏结果时，为对应约束记录守护证据；触发该守护本身不会产生一条违反诊断。若异常被捕获后仍返回坏结果，则报告该正常返回路径的反例。

### 4.4 正常返回、拒绝与入口快照

```text
require account.open else reject
ensure result.balance == old(account.balance) - amount
ensure account.balance == old(account.balance) on reject
```

- `require P` 给调用方增加前置义务。`else reject` 还给被调用方增加独立义务：在入口满足 `not P` 时不得正常返回。检查后一项时必须允许违反前置条件的输入进入模型。拒绝无需承诺特定异常类型或最终终止。
- 普通 `ensure` 在合法输入的正常返回上检查，可引用 `result`。`ensure Q on reject` 在实际拒绝退出时检查退出后的状态；每个子句单独取证。内部抛出后被本函数捕获的异常，须跟踪到实际出口，包括相关的清理代码。
- `old(expr)` 表示入口时表达式的值。静态模型可以保存旧标量或不可变值；运行时守护需要源码实际保存等价快照。复制可变对象的引用不能证明字段值已保存。
- 从已有守护尽力推导正常返回条件、拒绝条件及拒绝时保持的状态。调用方可使用适用的隐式证据。只有显式契约或已绑定接口规约才给调用方增加前置义务。某次整数除法要求分母非零，诊断应定位到该除法；它不能自行变成调用方的责任。
- 合取后的 `require` 矛盾时直接报 `violated`，关联产生矛盾的各条约束。在合法输入存在、模型证实其适用范围内所有正常出口均不可达时，可推导 `Never`；若同时有显式正常 `ensure`，则该条 `ensure` 为 `violated`。单条路径拒绝、超时和有界搜索未遇到返回，都不足以推导全域 `Never`。

契约表达式采用宿主语言的受支持写法，等价的有类型表达式归一到相同 IR。保留求值顺序、短路、数值类型和失败边界；无法翻译时诊断到子表达式。运行时推导随源码、部署假设和依赖变化重新计算。

## 5. 自动类型与 ADT 派生

### 5.1 统一派生规则

Python type hint 和 TypeScript 类型标注使用同一套归一化规则：标量、容器、Option、Union／Literal 等映射到 Core IR 的对应类型，dataclass、interface 和对象类型映射为 Record 或 ADT。浮点、可变性和只读标注保留宿主语义；无法确定的动态类型保留为 `Unknown`／`Opaque`，不强行精确化。

```text
TypeScript：{ balance: bigint; status: "active" | "closed" }
Core IR：  Record { balance: Int, status: Active | Closed }
```

参数标注定义分析的输入域，报告保留该前提；调用处须确认实参类型或使用已检查的入口守护。Python 浮点与 TypeScript `number` 保留浮点语义。只有操作数和所有相关中间运算都能证明整数精确性时才使用数学整数编码；单个 `Number.isSafeInteger(x)` 守护不足以保证后续加法精确。

### 5.2 派生失败时的默认行为

1. 优先使用局部类型推断；
2. 无法确定时使用 `Opaque` 或 `Unknown`；
3. 能继续分析的切片继续分析；
4. 不能继续的部分记录覆盖缺口；
5. 不强迫开发者立即补类型或契约；
6. 只有关键函数的严格门控可以要求消除这些缺口。

### 5.3 纯性与副作用分流

纯性不是可验证性的前置条件，而是用于选择语义和降低成本的分析信息：

| 代码特征 | 默认验证路径 |
| --- | --- |
| 纯函数、无逃逸局部修改 | 值语义 Function IR，优先 SMT 或 Lean4 |
| 有局部状态或顺序副作用 | 状态化 Function IR、前置后置条件与帧条件 |
| 含网络、数据库、时钟等 IO | Module IR／Machine IR，显式建模操作和环境动作 |
| 多节点协议、重试、故障与交错 | Machine IR，优先 Quint／TLA+ |
| 未知原生调用 | `OpaqueCall`，使用局部契约或 unsafe 信任边界 |

第一版可以使用以下内部分类：

```text
pure
local_mutation
input_mutation
global_state
nondeterministic
io
foreign
unknown
```

其中只有 `pure` 和可证明不逃逸的 `local_mutation` 默认进入**纯函数值语义路径**；其他类别不是“不可验证”，而是需要状态、效果或协议语义。

副作用检查规则包括：

- 是否修改输入、全局变量、模块状态或捕获的外部变量；
- 是否访问文件、网络、数据库、日志、时钟、随机数或环境变量；
- 是否调用未知函数、原生扩展或动态分派；
- 是否通过返回值、回调或共享对象泄露局部修改；
- 是否存在未受支持的元编程和运行时代码替换。

Python 中的属性访问、运算符重载、迭代和比较都可能执行用户代码；TypeScript 中也存在 getter、Proxy、闭包副作用和运行时类型擦除。因此纯函数值语义路径采用保守白名单，普通 Lint 可以提供较宽松的提示。无法确定时标为 `unknown`，并据此限制值语义翻译或转向显式效果模型，而不是默认纯。

## 6. 验证等级与降级门控

### 6.1 证据强度与信任来源分离

用于降级预算的默认强度序列为：

```text
proved > bounded_proved > runtime_checked
```

各等级含义如下：

- **proved**：对自动提取的模型完成一般性证明；
- **bounded_proved**：由 TLC 对从源码生成的 TLA+ 有限状态模型完成相应性质的检查；
- **runtime_checked**：通过 AST、控制流和条件匹配，静态确认源码在受支持的入口与正常出口路径上具有合格的 `require`／`ensure` 守护；运行时失败会拒绝或进入安全处理。

该序列是工程门控策略，不表示不同证据在所有逻辑场景下都能直接比较。

`unsafe` 不参与上述排序。它描述证据来源是人工承担信任责任，而不是工具完成检查。于是：

```text
unsafe_proved 与 bounded_proved 不可比较
```

前者声称范围更广但没有机器证明，后者范围有限但具有机器检查证据。

DSL 只提供 AST。验证器从中提取生产守护、生成 TLA+ 有限状态模型或生成 Lean 4 定理。证据与反例均来自相应后端。

完整的显式信任声明在策略允许时记为 `policy_result: unsafe`，其 `own_level` 和 `effective_level` 均为 `null`。使用该声明的调用方保留自己的后端结果和指向声明的依赖路径。`unknown` 表示缺少契约、证据或分析覆盖。

### 6.2 最小配置

全局默认：

```yaml
max_downgrade: 1
```

函数局部默认只写目标：

```text
verify: bounded_proved
```

确需覆盖全局策略时增加一行：

```text
verify: bounded_proved
max_downgrade: 0
```

不引入显式 fallback。工具根据现有证据和降级预算判断门控结果。

### 6.3 有效证据

证据的最小身份是「一条约束、一个验证问题、适用路径及范围」。同一 `require P else reject` 同时产生调用方输入义务和被调用方拒绝义务。先匹配谓词、类型与输入域、可观察状态、出口语义、模型边界和假设，再比较等级。对合法输入的一般性证明不能替代非法输入的拒绝证据。

```text
effective(claim, path, scope) =
    min(自身证据等级, 该路径上实际用于证明该性质的各项依赖的有效等级)
满足预算 ⇔ rank(effective) >= rank(intent) - max_downgrade
```

逐路径检查调用点前置条件。有界依赖只在已覆盖的交集内可用；其他范围独立检查。对同一约束保留可用证据、假设与缺口，按所有适用路径汇总。两份证据若分别描述正常返回和拒绝行为则并列保存，不按等级互相覆盖。遇到第一个反例后继续检查其余分支。路径可按明确条件合并；资源耗尽时列出尚未覆盖的分支或迭代范围。函数和模块摘要只索引这些结果。

例如，一条后置条件自身完成了有界检查，但该性质的必要依赖只有 `runtime_checked`：

```text
目标：bounded_proved
实际：runtime_checked
降级距离：1
max_downgrade = 0：不通过
max_downgrade = 1：通过，并明确展示实际等级
```

门控允许降级只表示工程上接受该保障，不表示该性质已经获得 `bounded_proved` 证据。

### 6.4 降级沿依赖链累计

```text
A：proved，允许降级 1
  └─ B：bounded_proved
       └─ C：runtime_checked
```

上例的边表示同一性质的必要依赖。A 的这条性质的有效证据为 `runtime_checked`，相对目标下降两级，不能因为每条调用边分别检查就放行。

局部更宽松或更严格的配置只影响该函数的门控，不篡改依赖证书，也不阻断上层重新计算整体有效证据。

### 6.5 门控结果

- `satisfied`：实际证据满足目标，没有使用降级；
- `accepted_with_downgrade`：实际证据低于目标，但在允许预算内；
- `unsafe` 表示当前信任策略允许调用方把该声明用作假设，声明本身没有验证等级。
- `unmet`：没有足够证据满足允许范围或当前策略拒绝使用必需的信任声明；
- `violated`：模型给出了违反目标性质的具体反例；无需人工确认或自动重放即可获得该状态；
- `unknown`：分析无法形成有效结论。

`violated` 也用于已经确认的契约错误，报告给出原因及相应证据：矛盾的前提、显式正常后置条件与已证 `Never` 冲突、调用点所需保证在被调用方显式或推导契约中缺失。最后一种应同时列出所需和可提供的保证；只有得到具体坏状态才附运行路径反例。求解超时或不支持的理论记录为未知，证据等级不足记录为 `unmet`。

工具报告当前源码每条约束的实际证据及策略判定。跨提交比较、baseline、ratchet 和 CI 阻断决策归报告消费者。

### 6.6 unsafe：显式的局部信任边界

借鉴 Rust 的 `unsafe`，允许开发者对工具暂时无法分析的函数或局部区域承担契约责任。其语义是**受信任声明**，不是工具证明：

```text
verify: unsafe_proved
```

等价于声明一个一般性契约，同时记录该契约没有经过工具证明。局部区域也可以声明：

```text
@unsafe_proved
ensure valid_normalized(result)
modifies none
```

设计规则如下：

1. `unsafe` 与证明强度正交，不将 `unsafe_proved` 简单排在 `bounded_proved` 之前或之后；
2. `unsafe_proved` 保留一般性契约范围，`unsafe_bounded_proved` 保留明确有界范围；
3. 安全调用方可以使用该契约继续证明，但最终证据必须包含对应的 unsafe 依赖；
4. `max_downgrade` 控制证据等级，unsafe 是否允许由独立安全策略控制，两者不能互相替代。

门控因此是两个独立判断，而不是查一张组合等级表：

```text
强度是否满足：rank(effective_level) >= rank(intent) - max_downgrade
信任是否满足：所有 unsafe 依赖均符合当前允许与审计策略
```

只有两者同时成立才通过。`max_downgrade = 0` 并不意味着自动禁止 unsafe；是否禁止由信任策略明确决定。

5. 严格模式可以拒绝未经批准的 unsafe；普通模式可以允许，但必须展示其位置和审计状态；
6. unsafe 区域需要声明对外的 `require`、`ensure`、`modifies` 和必要异常语义，不能只写“信任这里”；
7. 初次声明记为未经审计。审计记录绑定代码、契约和范围的内容摘要；相关内容变化后标记审计已失效；
8. unsafe 不等于关闭 Lint，其他可检查问题仍应报告；
9. Evidence IR 必须能从任一验证节点沿 `dependencies` 展开 `trusted_scopes`，形成带源码位置、信任契约和审计状态的 unsafe 风险路径，供运行事故优先排查。

不建议机械地为所有等级制造 unsafe 版本：

- `unsafe_proved` 与 `unsafe_bounded_proved` 有明确用途；
- `runtime_checked` 的函数体本来就未证明，真正需要标注的是是否信任手工检查器及其覆盖范围；
- `tested` 表示实际执行证据，不存在有意义的“未执行但被 unsafe 标记为已测试”；
- 报告用 `unsafe` 标记获准的信任声明，并在 `risk_paths` 记录直接和传递依赖的声明位置、理由、摘要及审计状态。

因此，源码可以接受 `unsafe_proved` 这类简洁写法，但内部统一表示为“契约范围＋trusted 标记＋审计状态”，而不是新增一套完整证据等级。

unsafe 同时是持续保留的风险索引：它不仅回答“这次验证信任了什么”，还回答“运行保障失效时应优先检查哪里”。风险路径只表示排查优先级，不自动认定 unsafe 区域就是事故根因。

## 7. 文件、模块与系统级验证

### 7.1 验证单元不只有函数

系统提供四种验证单元：

```text
Function：单个函数的输入输出契约
File：一个源文件内多个操作共同维护的性质
Module：可以跨越多个文件的抽象状态机或组件契约
System：多个模块及其环境共同满足的安全性和时序性质
```

文件与模块规约是一等验证目标，不是函数契约的语法糖。函数契约描述一次调用；模块规约描述初始化、多个公开操作、允许的操作序列、环境动作和跨操作不变量。

模块目标不会自动改写成每个函数的目标。模块可以整体做有界协议检查，而参与函数仍分别只有运行时检查或局部证明。

文件只是默认的组织容器，不一定就是正确的抽象边界。一个验证单元由以下内容共同确定：

```text
VerificationUnit =
    抽象或代码状态
    直接引用的源码操作集合
    环境与故障假设
    需要检查的性质
```

边界选择遵循“**尽可能小，但不能小于目标性质所依赖的状态与干扰闭包**”：

1. 一次调用的输入输出足够表达性质时，使用函数单元；
2. 多个操作共同修改状态并维护不变量时，将这些操作和状态放入同一单元；
3. 性质依赖跨模块消息、并发交错或故障时，将相关参与者纳入单元，或把外部行为声明为环境假设；
4. 与目标无关的内部细节应隐藏在 OpaqueCall 或 unsafe 信任边界后。

单元太小会漏掉干扰路径，产生虚假的安全感；单元太大则会增加状态空间和人工抽象成本。因此模块规约的核心是选择操作与状态范围，源码名字通常可以直接沿用。

### 7.2 文件级规约示例

Python 文件可以在模块 docstring 中直接声明：

```python
"""
@module ledger
verify: bounded_proved

invariant NonNegativeBalance:
    forall a: Account, a.balance >= 0

operations: deposit, withdraw, transfer
"""
```

TypeScript 文件可以在文件头部声明：

```typescript
/**
 * @module ledger
 * verify: bounded_proved
 *
 * invariant NonNegativeBalance:
 *   forall a: Account, a.balance >= 0n
 *
 * operations: deposit, withdraw, transfer
 */
```

该规约生成模块级验证目标，而不是给三个函数分别追加一条后置条件。工具还需要检查：

- 初始状态是否满足不变量；
- 每个已绑定操作是否保持该不变量；
- 是否存在未覆盖的公开状态修改路径；
- 操作之间是否允许交错；
- 环境是否可能绕过公开操作直接修改状态。

只有“初始状态成立”与“所有可达步骤保持性质”组合起来，才能形成关于可达状态的模块不变量结论。

### 7.2.1 操作边界选择器

```text
invariant TotalSupply on transfer[entry, exit]:
    ledger.total == 100
```

选择器语法为 `on 操作符号[事件, ...]`，操作符号可使用已绑定的限定名。省略选择器时，状态不变量在初态和每个可达原子步骤结束时检查。选中边界只改变该条性质的观察点。其他性质和并发观察者仍可看到模型中可交错的步骤。

| 事件 | 对应状态 |
| --- | --- |
| `entry` | 进入该操作、执行第一条语句前 |
| `return` | 正常返回时 |
| `reject` | 已识别的拒绝实际离开操作时 |
| `exit` | 全部实际出口，包括正常返回、拒绝和其他异常退出 |

事件列表取并集。若某类异常出口无法分析，`exit` 报告须列出缺口。若不同边界要求不同表达式，则各写一条性质。已有 `require P` 和 `ensure P` 可以推导条件性的出入口保持性质；入口前提须另有证据才能认定每次调用均满足它。

模块检查前须从源码绑定或规约补足初态、状态映射与操作更新。初态违反应交付零步反例。snapshot 不做锁分析，也不默认把整个操作当作原子步骤；人工原子性标注须记录作用域并进入相关证据的假设。无法建模的可观察交错产生缺口。

### 7.3 模块级性质类型

1. **状态不变量**：例如任意时刻余额非负、最多一个领导者；
2. **状态转换约束**：例如已提交订单不能回到未支付状态；
3. **跨操作关系**：例如编码后再解码恢复原值；
4. **时序目标**：例如已接受请求最终完成；
5. **精化性质**：具体模块的行为包含于抽象协议允许的行为；
6. **兼容性关系**：新版本接受旧输入并保持声明的可观察结果。

时序目标示意：

```text
temporal RequestCompletes:
    accepted(r) leads_to completed(r)
```

例如，分布式写操作即使内部包含网络、磁盘和数据库 IO，也可以声明模块级目标：

```text
@module replicated_writes
verify: bounded_proved

temporal WriteProgress:
    write_accepted(w) leads_to write_finished(w)

environment:
    message_loss, message_reorder, timeout, node_restart
```

翻译后的 Machine IR 将发送、接收、持久化、响应和重试表示为动作，将消息丢失、乱序和节点重启表示为环境行为。函数是否纯与该目标是否可验证没有前置关系。

需要区分“系统不会进入无合法进展的死锁状态”和“写操作最终完成”：前者通常是可达状态上的进展条件，后者是更强的活性性质。二者都可能依赖公平性、重试上限、故障频率和节点恢复等假设。

调度默认对每个持续就绪的任务采用弱公平性，允许项目配置覆盖或关闭，无需在源码声明。编译到 Machine IR 的公平性作用于具体任务的调度动作；报告记录来源、任务范围、故障与环境假设。任务是否入队、获得执行后是否完成仍是独立待验证性质。

### 7.4 AST 提取、人工抽象与操作绑定

对于协议级验证，AST 主要提供代码骨架，而不是完整设计语义：

| AST 和类型通常可以提取 | 通常需要人工声明或确认 |
| --- | --- |
| 公开函数、参数、返回值和调用关系 | 哪些函数共同构成一个抽象协议操作 |
| 局部控制流、分支、循环和异常出口 | 抽象状态及代码状态到抽象状态的映射 |
| 已识别的锁、事务、网络、数据库和异步边界 | 原子性、持久性、超时与部分完成语义 |
| 字段读写和已识别的消息发送接收点 | 消息丢失、乱序、重复和节点故障模型 |
| 代码中已有的断言和显式状态标签 | 活性目标、公平性和环境进展假设 |

例如，AST 可以发现 `db.commit()`，但仅凭语法无法确定它是否意味着抽象协议中的 `WriteCommitted`；也无法自动得知响应丢失后重试是否幂等、节点何时恢复，以及“写操作最终完成”依赖什么公平性。

因此，协议模型采用“**自动骨架＋集中人工抽象**”：

1. 工具从 AST 生成公开操作、状态访问、IO 点和潜在交错点清单；
2. 开发者在文件级或模块级规约中声明抽象状态、动作绑定、环境和目标；
3. 工具将函数体中与已识别库对应的操作自动接入这些动作；
4. 无法绑定的状态修改、公开操作和效果点形成覆盖缺口；
5. 只有自动匹配失败的位置才需要局部标注。

默认情况下，模块规约直接引用源码符号，IR 动作也使用稳定的源码符号标识：

```text
operations:
    WriteService.accept
    WriteService.commit
    WriteService.complete
```

Quint／TLA+ 后端可以对这些名字做语法转义，但源码位置、符号身份和生成动作之间的对应由工具自动保存，不需要开发者维护命名映射表。

只有以下情况才需要显式绑定：

- 多个函数需要折叠为一个抽象动作；
- 一个函数的不同分支需要拆成多个协议动作；
- 抽象状态不是代码状态的直接同名字段；
- 希望用更简洁或更稳定的设计名字隐藏实现改名。

例如：

```text
action Commit <- WriteService.commit, WriteService.replica_commit
```

绑定支持多对多关系，但它是默认身份映射的例外机制，而不是每个模块都必须维护的表。

如果存在公开操作或外部写入路径没有纳入验证单元，工具应报告覆盖缺口，而不是默认它们保持不变量。人工绑定和故障假设进入证据记录；它们使模型可被审查，但不自动证明真实实现完全符合模型。

### 7.5 模块级运行时检查

模块不变量可以在公开操作边界、事务提交点或其他明确的静止点检查，而不是在内部每个赋值后检查。协议和时序性质可以通过结构化事件轨迹做运行时监控。

运行时模块检查同样只覆盖实际执行和已接入边界。共享状态上的检查还需要明确原子性，避免检查通过后状态立即被其他执行流修改。

### 7.6 模块证据与降级

对每条模块或系统性质使用 §6.3 的组合规则，单独匹配必要操作、环境假设、边界事件与状态范围。强度沿匹配的依赖取最小值，unsafe 风险路径取并集。列出未绑定操作和未覆盖的故障或交错。模块证据不得把被规约禁止的请求预先从实现行为里过滤掉，否则无法检查实现是否实际拒绝了它。

### 7.7 第三方依赖的三种接入方式

1. 库级侧车规约，适用于可复用的标准接口；
2. 本地包装器，适用于项目内反复使用的依赖；
3. 调用点局部标注，适用于一次性或上下文相关的约束。

Python 调用点示意：

```python
value = native_normalize(data)  # @verify assume: valid_normalized(value); pure
```

TypeScript 调用点示意：

```typescript
const value = nativeNormalize(data); // @verify assume: validNormalized(value); pure
```

这些语法仅表示设计意图，最终词法可以调整。标注被归一化为仅作用于当前调用的 `OpaqueCall`，并进入证据的假设集合。重复出现相同假设时，Lint 可以建议提取包装器，但不强制。

### 7.8 局部标注用于补足分析，不用于隐藏语义

可选标注包括：

| 场景 | 可补充的信息 | 证据影响 |
| --- | --- | --- |
| 循环分析 | 循环不变量、终止度量 | 后端仍需检查 |
| 副作用推断失败 | `modifies`、所有权或更精确类型 | 视可检查性确定是否成为假设 |
| 第三方或原生调用 | 局部契约、`OpaqueCall` | 形成显式假设 |
| 工具无法分析的函数或局部区域 | `unsafe_proved`、`unsafe_bounded_proved` | 形成带范围和审计状态的信任边界 |
| 代码区域对应抽象动作 | `implements`、状态映射 | 用于精化或一致性检查 |
| 原子性抽象 | 事务或锁边界 | 底层机制可能仍需信任 |
| 自动求解失败 | 引理或证明提示 | 引理仍需后端验证 |

标注不能将不支持的代码自动变成可信代码。尤其是 `pure`、`atomic` 和外部契约，如果无法由工具验证，必须保留为显式假设。

## 8. IR 总体设计

### 8.1 分层而非单一通用语言

IR 面向内部分析和源码映射，不是开发者需要学习的新语言。整体分为六层：

```text
Core IR
  ├── Function IR：纯计算与顺序控制流
  ├── Module IR：状态抽象、操作绑定与模块依赖
  ├── Machine IR：状态、动作与行为
  ├── Judgment IR：需要检查的判断
  └── Evidence IR：结果、范围与信任边界
```

其中 Core IR 提供共享类型和表达式；Function IR 与 Machine IR 是两种不同视角；Module IR 是组织与绑定层，可降解为 Machine IR 和相应验证目标；Judgment IR 描述验证问题；Evidence IR 统一后端结果。

### 8.2 Core IR

第一版建议包含：

```text
类型：
    Bool、Int、Float64、String、Bytes、BV(n)
    Option、Result、Sum、Product、Record
    Seq、Set、Map
    Opaque、Unknown

表达式：
    变量、常量、算术、比较、逻辑
    条件表达式、量词、函数调用
    old(x)、result
    choose x: T where P(x)

元数据：
    源码位置与源码区间
    定义域条件
    类型与副作用摘要
    内容哈希与依赖版本
```

必须显式处理以下语义：

- 数学整数、浮点数和固定位宽整数不能混用；
- 除零、越界等部分运算需要定义域条件；
- 纯表达式与副作用操作分离；
- `choose` 表示非确定选择，不表示随机数；
- 不支持的语义产生 `unsupported` 或覆盖缺口，不能静默删除。

### 8.3 Function IR

纯函数可直接表示为数学定义；顺序函数使用带源码映射的控制流表示：

```text
Function =
    参数与返回类型
    require / ensure
    modifies / raises
    body：SSA 或控制流图
    loops：循环不变量与终止度量
    calls：内联调用、契约调用、不透明调用
```

对应判断主要包括：

```text
Hoare(pre, function, post)
Terminates(function, measure)
```

第一版只选择小而稳定的宿主语言子集，例如局部变量、算术、布尔运算、条件、返回、简单不可变数据和纯函数调用。通用堆、别名、动态分派和复杂异常可以后置。

### 8.4 Module 与 Machine IR

Module IR 负责容纳文件级和模块级验证需求：

```text
Module =
    StateSchema
    StateAbstraction
    InitialConditions
    SourceOperations：直接引用稳定源码符号
    OptionalBindings：仅用于非身份抽象
    PublicMutationBoundaries
    ImportedModules
    EnvironmentAssumptions
    Goals
    ExtractionProvenance：自动提取、人工绑定或显式假设
    CoverageGaps：未绑定操作、状态修改与效果点
```

它不另造一套程序语义，而是将操作绑定、状态抽象和环境假设降解为 Machine IR，将不变量、时序和精化要求降解为 Judgment IR。每条性质保留独立的 Evidence，由其所属验证单元索引。

Machine IR 是 Quint／TLA+ 与 Lean4 协议分析的共同桥梁：

```text
Machine =
    State
    Init(State)
    Step(State, State)
    EnvironmentActions
    Fairness
    Stuttering
    Parameters
```

停顿和公平性必须进入共享语义，不能由某个后端自行补充。环境动作用于表示网络、时钟、故障和其他非实现动作。

一个函数的不同分支可以对应多个抽象动作，多个函数也可以共同实现一个事务动作。代码与模型之间需要可追踪性，不要求机械的一一对应。

### 8.5 Judgment IR

第一版可以支持：

```text
Hoare(pre, function, post)
Invariant(machine, predicate)
Temporal(machine, formula)
Refines(abstract_machine, concrete_machine, abstraction_map)
```

时序表达式的最小集合为：

```text
always P
eventually P
P leads_to Q
```

入口可满足性、正常出口可达性、拒绝条件、适用边界与调用点所需保证分别生成验证问题；仅验证 Hoare 公式会漏掉矛盾前提和显式 `ensure` 与 `Never` 的冲突。

后端没有能力表达某个判断时，应返回不支持或降低分析覆盖，不能改写为更弱性质后仍按原目标报告。

### 8.6 Evidence IR

```text
Evidence =
    claim_id / judgment / source_origin / observation_events
    path_condition / applicability / target_level / policy_result
    own_level
    effective_level
    scope
    assumptions
    dependencies
    trusted_scopes
    audit_status
    bounds
    source_map
    counterexample
    coverage_gaps
    completion / explored_states_or_depth / stop_reason
    backend_artifact / tool_versions
```

内部证书可以表达多种组合，但用户界面不需要为这些组合创造新等级。默认只展示：

1. 目标等级；
2. 实际有效等级；
3. 门控是否通过；
4. 范围、假设和覆盖缺口数量；
5. 可操作反例或最主要的未满足原因。

## 9. 后端映射

SMT、Quint／TLA+ 和 Lean4 是并列后端，Quint 不是其他后端的中间表示。共享的是 Core IR 的类型与表达式、Judgment IR 的验证目标以及 Evidence IR 的结果协议：

```text
                         ┌─ Function IR → 验证条件生成 → SMT-LIB／Why3 → SMT 求解器
Core IR + Judgment IR ───┼─ Machine IR ─────────────────→ Quint → Apalache／TLC
                         └─ Function／Machine IR → Lean 语义嵌入与定理 → Lean4
                                                        ↓
                                      统一转换为 Evidence IR、源码映射和诊断
```

后端翻译器可以使用各自最自然的语义，不要求函数验证先编码成协议状态机，也不要求 Lean4 复用 SMT 或 Quint 的产物。共享 IR 只保证验证目标、源码身份和证据口径一致，不追求用一种编码适配所有工具。

### 9.1 TLA+ 与 Quint

Quint 是优先评估的工程化协议后端。Machine IR 的 State、Init、Step 和 EnvironmentActions 可以映射为 Quint 的状态变量与动作，Judgment IR 的不变量和时序目标映射为相应 Quint 性质。这样可以复用其类型检查、效果系统、模拟器、IDE、反例轨迹和模型检查器集成，而不必自行实现协议开发环境。

推荐主路径为：

```text
Python／TypeScript AST 与集中模块规约
    → Module IR／Machine IR
    → Quint
    → Apalache／TLC
    → 带源码映射的 Evidence IR 与 violated 反例
```

Quint 与本文设计的重叠主要在协议规约、状态动作、类型与效果、模拟和模型检查。它不替代源码分析、抽象单元选择、源码操作绑定、证据降级预算、unsafe 信任门控和多后端分派；这些仍是本项目的核心工作。

Quint 验证的是规约模型，不负责建立自动提取模型与 Python／TypeScript 实现之间的一致性。Quint 反例进入本项目后直接形成 `violated`，同时保留源码映射和模型假设。若反例来自提取错误或不可能路径，开发者必须显式调整 unsafe 信任边界或封装函数的 `runtime_checked` 契约；项目不提供“人工确认后才算 violation”的状态。

Quint 的能力限制也必须进入后端选择：模拟器不支持时序性质，Apalache 对时序性质只有部分支持，完整时序检查应优先选择其 TLC 路径。需要一般性交互证明时仍选择 Lean4 或其他证明后端；Quint 本身不替代 TLAPS 或 Lean4。

直接 TLA+ 后端仍予保留，用于已有规约、TLAPS 或 Quint 表达能力不足的场景。

- Core IR 的 Record、Seq、Set、Map 映射为相应 TLA+ 数据结构；
- 纯函数可映射为数学运算符；
- 顺序控制流可映射为带 `pc` 的状态机；
- Machine IR 映射为 `Init`、`Next`、完整规约和公平性；
- `Invariant` 与 `Temporal` 映射为对应性质；
- TLC 只接受可有限枚举的实例，并返回明确边界；
- TLAPS 可对部分模型给出一般性证明，但不能自动消除所有证明工作。

### 9.2 历史 SMT 设计

SMT 后端直接消费 Function IR，不经过 Quint。推荐链路为：

```text
Function IR
    → 验证条件生成器（VCG）
    → SMT-LIB，或 Why3 等多求解器分派层
    → Z3、cvc5 等求解器
    → 证明状态或带源码映射的反例
```

Core IR 的 Bool、Int、固定位宽整数和代数数据类型映射为求解器相应理论；Record、Option、Union 和有限构造子优先使用 SMT-LIB datatype 编码。Seq、Set、Map 是否使用原生理论或公理化编码由能力层决定。Float64、动态对象和未知调用不能静默翻译成数学整数或纯函数。

对于顺序程序，验证条件生成器基于 `require`、函数体、`ensure`、`modifies` 和循环标注产生判断。部分正确性的核心形式为：

```text
require(args) ⇒ wp(body, ensure(args, result))
```

其中 `wp` 是最弱前置条件。无循环切片可直接符号化；循环需要工具生成或开发者提供不变量，终止性需要单独的度量与验证条件。被内联的调用进入函数体，按契约组合的调用则同时检查调用点前置条件，并只使用被声明的后置条件和修改范围。OpaqueCall 的未验证契约必须进入假设集合。

实现时把“后置条件可能失败”编码为求解查询：

```text
assert(require(args) ∧ ¬wp(body, ensure(args, result)))
```

- `unsat`：在提取模型和已声明假设下，没有违反该验证条件的输入；所有必要验证条件都成立时，可形成模型上的 `proved` 证据；
- `sat`：求解器模型经 Core IR 和源码映射还原为具体输入与路径，直接标记为 `violated`；
- `unknown`、超时或不支持理论：只形成 `unknown` 或门控 `unmet`，不能当作通过。

SMT 不等于有界测试。若验证条件覆盖完整声明输入域并被证明有效，证据可以是模型上的一般性 `proved`；由配置裁剪输入域后得到的局部 SMT 结果记录范围和查询；`bounded_proved` 仅由 TLA+/TLC 有限状态检查产生。非线性算术、复杂量词、堆和递归定义可能导致求解失败，此时可尝试 Lean4，但不自动降低证据目标。

### 9.3 Lean4

Lean4 后端同样直接消费 Core IR、Function IR 或 Machine IR，不经过 Quint。对于纯函数，编译器生成 Lean 定义，把 `Hoare(pre, function, post)` 翻译成定理；对于顺序或状态化程序，则生成状态关系、单子（monadic）执行语义或归纳定义，再表达对应定理。

- Core ADT 映射为 `inductive`、`structure` 和相关定义；
- 纯 Function IR 映射为函数定义和定理；
- 递归定义需要终止性依据，不能将任意部分函数直接当作普通逻辑定义；
- Machine IR 可映射为 `State`、`Step` 和归纳定义的 `Reachable`；
- 状态机不变量可表示为关于所有可达状态的定理，通常通过对可达性归纳证明；
- 时序性质可表示为合法状态轨迹上的命题。

工具可以自动尝试简化、算术、有限判定和归纳等策略，也可以接受局部引理与证明提示；最终只有 Lean 内核接受的证明项才形成 `proved` 证据。搜索失败、超时和未完成定理分别形成未知或保障不足，不能把 `sorry` 或人工声明当作机器证明。局部 unsafe 契约可以作为公理式信任输入，但必须出现在 Evidence IR 的 trusted_scopes 中。

Lean4 证明的是生成定义和定理所表达的模型。源码到 Lean 的提取器、宿主语言未建模语义以及人工抽象不会因为证明项通过内核检查而自动变得可信。第一版无需为所有后端统一证明格式，只需统一验证目标、证据范围、源码映射和门控结果。

### 9.4 按验证目标自动选择后端

后端选择由 Judgment IR、验证目标和后端能力共同决定，不要求开发者在源码契约中指定证明语言。默认策略为：

| 验证目标 | 优先后端 |
| --- | --- |
| 简单函数契约、算术与局部控制流 | SMT |
| SMT 理论可支持的一般性输入域契约 | SMT；成功时可形成 `proved`，不局限于有界检查 |
| 状态机、跨模块不变量、合法操作序列 | Quint／TLA+ |
| 有界时序或模拟检查 | Quint，按具体性质和检查器能力分派 |
| 完整时序性质，例如一般性的 `leads_to` | 优先 TLC 路径；必要时 Lean4 |
| 严格算法证明、复杂归纳或复杂数学 | Lean4 |
| 源码已有可执行契约守护 | AST／控制流守护检查，形成 `runtime_checked` |

选择器同时考虑类型支持、递归与终止性、状态是否可有限枚举、公平性和资源预算。首选后端不支持时，可以尝试其他语义兼容的后端；这属于求解路径选择，不改变开发者声明的证据目标，也不等同于允许证据降级。

源码中不写 `backend: tla` 或 `backend: lean`。后端名称只出现在诊断详情和证据产物中，便于定位与复现。

### 9.5 后端能力检查

后端按能力接受 IR，不要求所有后端覆盖全部判断：

- Quint 提供协议规约、类型与效果检查、模拟和模型检查器集成；具体结论范围仍由所选模拟器或检查器决定；
- Apalache 与 TLC 的输入、状态空间和时序性质支持不同，选择器不能只按“Quint 后端”统一宣称能力；
- TLC 强调有限模型自动检查；
- SMT 后端消费 Function IR 的验证条件，通过 SMT-LIB 或 Why3 调用具体求解器，并按理论、量词和数据类型支持度选择编码；
- TLAPS 和 Lean4 可以表达一般性证明，但自动化程度和证明成本不同；Lean4 证据必须由内核接受；
- `runtime_checked` 后端只确认源码中可执行、无副作用且路径覆盖合格的守护；不执行函数体证明，也不要求为了获得该等级而自动插入检查器。

翻译器需要保留数值、定义域、失败和副作用语义。无法保持时应放弃该切片，而不是以看似成功的弱模型代替。

## 10. Lint 诊断与反例交付

### 10.1 诊断类型

1. **契约违反（`violated`）**：模型给出具体反例后立即报告，不等待人工确认或自动重放；
2. **保障信息**：在特定范围内未发现反例，或提取模型上完成一般性证明；
3. **覆盖不足**：存在未翻译语句、未知调用或未检查契约；
4. **门控不足**：实际证据低于目标且超出降级预算。

“未发现反例”不能展示为“实现正确”。示例输出：

```text
未发现反例
范围：0 <= balance <= 100，0 <= amount <= 100
未覆盖：数据库调用、异常路径
```

### 10.2 反例直接构成 violation

IR 节点和反例状态保留源码映射。工具默认报告：

- 函数或模块名、源码行和失败契约；
- 具体输入、关键中间状态和触发路径；
- 反例所属的分析范围；
- 与结论有关的模型假设和抽象边界；
- 对应的源码操作或状态位置。

模型反例不经过人工确认中间状态。自动反例重放依赖代码可测试性、外部依赖隔离、输入构造和副作用控制，可以作为独立增强，但不是 `violated` 的判定前提。

TypeScript 诊断示意：

```text
legacyQuote 调用点：违反 require cost >= 0n

反例：
  cost = -1n
  rate = 100n

路径：
  quoteService.ts:42 调用 legacyQuote

状态：
  violated
```

### 10.3 抽象错误导致的 violation

如果反例来自 AST 理解错误或模型中不可能出现的控制流，不提供“人工确认”或“标记误报”状态，而是要求显式修复抽象：

1. **unsafe 绕过**：对无法正确提取的分支或区域声明带范围和理由的 unsafe 信任边界；该区域进入 `trusted_scopes`，继续接受独立信任门控和审计；
2. **封装函数补充 `runtime_checked` 契约**：在包装器入口和正常出口实际校验 `require`／`ensure`，工具通过 AST 与控制流确认后，在检查成功的路径上使用这些约束排除不可能状态。

两种方式都通过修改显式模型边界后重新验证来消除反例。unsafe 不会提高证据强度；`runtime_checked` 依赖仍参与有效证据的最小值计算，调用方不能因此把依赖改写成 `proved`。如果既不修正代码，也不修正抽象边界，该诊断保持 `violated`。

### 10.4 运行事故中的 unsafe 风险路径

如果一个 `bounded_proved` 函数在实际运行中违背了已检查约束，工具应根据事故发生时所固定的 Evidence IR 版本生成排查报告，首先展开与该函数及失败性质相关的 unsafe 依赖路径：

```text
事故：transfer 违反 ensure balance >= 0
验证证据：bounded_proved

优先排查的 unsafe 路径：
  transfer
    → normalize_remote_amount
      → unsafe U17
        位置：ledger/native_bridge.py:84
        信任契约：ensure normalized(result)
        审计状态：approved
```

报告还应列出该结论的输入边界、环境假设、相关 `runtime_checked` 依赖和源码映射版本，以区分 unsafe 假设失效、实际输入越出已检查范围、模型提取缺口等其他可能。多条路径优先展示与失败契约直接相关、距离失败节点近或审计已失效的 unsafe 区域，不制造看似精确的风险分数。

这是一项辅助故障定位能力，不是新的证据等级，也不把“首先检查 unsafe”解释为“unsafe 已被证明是根因”。如果链路上没有 unsafe，报告应明确说明，并转而展示边界、假设和覆盖缺口。

## 11. 渐进迁移路径

### 阶段一：零契约分析

- 从类型标注派生 ADT；
- 建立保守的纯性与副作用分析；
- 翻译可支持函数切片；
- 识别已有断言的守护证据，检查未受守护的整数除零及调用点义务；
- 模型反例直接作为 `violated`；报告记录反例输入、路径、约束和范围。

### 阶段二：少数函数增加契约

- 优先选择纯计算、权限判断、额度计算、状态决策等高价值函数；
- 先写最重要的部分契约，不要求完整描述所有行为；
- 根据成本选择 `runtime_checked`、`bounded_proved` 或 `proved`；
- 未标注代码继续正常运行和分析。

### 阶段三：跨函数规约

- 只为真正存在全局不变量或协议性质的模块增加规约；
- 引入 Module IR、Machine IR、状态映射和必要的局部证明提示；
- 优先通过 Quint／Apalache／TLC 检查协议模型，使用 Lean4 处理需要归纳或复杂数学的部分。

### 阶段四：关键路径严格门控

- 对少数关键函数将 `max_downgrade` 覆盖为 `0`；
- 逐步减少可接受的外部假设和覆盖缺口；
- 查看每条关键性质及必要依赖的实际等级与信任来源；
- 不以全代码库达到 `proved` 为项目成功标准。

## 12. 历史 v0.1-snapshot 实施与交付

### 12.1 工程边界

TypeScript 实现 CLI、共享 IR、路径与证据分析、报告以及后端适配。Python 前端读取 Python AST，TypeScript 前端读取编译器的类型和符号；两者输出带版本、源码区间和类型语义的 IR。后端只消费 IR。函数链路为 Function IR → 验证条件 → SMT-LIB → 求解器。状态机优先评估 Machine IR → Quint → 模型检查器；保留直接生成 TLA+ 并用 TLC 检查有限状态模型和活性的路径。模拟或有限轨迹前缀不能单独证明一般活性。Lean4、完整堆、通用异常分析、复杂并发、Rust 性能优化和自动反例重放属于后续工作。单次运行可以报告局部不支持。

`veryveri check` 是本地入口，从当前源码生成同一批证据的终端摘要、可展开的逐约束详情和带版本的 JSON 产物。按次保存实际送检的 SMT-LIB 或规约及模型配置、检查器版本、结果和源码映射；证据按产物引用定位到具体查询或性质。审阅历史报告时使用当次报告绑定的源版本与摘要。配置提供有限域默认值，单个目标可覆盖。报告区分配置的输入域、初态与步数边界、实际探索统计、停止原因以及检查是否完整。后端未提供的统计量留空。

### 12.2 实施顺序

每个里程碑交付一条可从 CLI 运行的链路。完成所有里程碑并通过 §13 的验收才交付 snapshot。

| 里程碑 | 交付物与前置依赖 | 完成判据 |
| --- | --- | --- |
| M1 函数反例 | Python 整数和布尔切片、分支、源码映射、SMT-LIB、最小报告；同时在本仓库运行 CLI | 无契约整数除零有具体输入；修复后该反例消失。报告区分不支持路径和成功路径 |
| M2 双语言与出口 | 复用 M1 的 Core IR；接入 TS、ADT、有界域、显式与隐式契约、守护及出口分类 | 双语提款示例、有界检查、快照和断言三种目标情形通过独立样例 |
| M3 证据组合与自举 | 逐约束和路径报告、跨函数匹配、OpaqueCall、unsafe 审计、降级预算、产物追踪 | 工具检查本仓库的降级计算和信任传播真实实现；向测试副本注入边界比较或传播错误，可定位到被破坏的性质 |
| M4 模块与时序 | 绑定初态和更新、操作边界事件、Machine IR、状态机后端、逐任务公平性、状态映射 | 从源码绑定到模型再还原零步、两步及活性循环反例；同一模型可切换公平性 |
| M5 发布验收 | 汇总两个前端、两个后端和仓库自举的当前运行产物 | 模拟项目及 veryveri 自身均能从终端查看各项证据并打开对应产物；完整通过 §13。交付后由使用者接入生产项目并反馈 |

## 13. Snapshot 验收用例

预期结果由独立样例给出，避免提取器和被验证代码共享同一个错误。有限小域可逐个执行并核对预期。每项都核对约束身份、实际范围、源码映射及相应查询或模型。

| 场景或改动 | 必须观察到的结果 |
| --- | --- |
| 双语 `withdraw` 把减法改成加法；把严格正数错误实现为允许零 | 各语言的对应 `ensure` 分别得到反例；边界样例返回零。修复后验证相同范围 |
| 除零与出口守护并存 | 零分母定位到运算；正常返回非负数可独立获得守护证据。显式调用前置义务仅来自契约或绑定的接口 |
| 非负出口 `assert`：启用、捕获后返回负数、优化移除 | 依次为守护证据、捕获分支反例、优化环境反例。新增绕过守护的出口后，依赖原隐式证据的调用方重新分析 |
| 拒绝关闭账户前先扣款，再抛异常 | 不得正常返回这一义务成立；`ensure account.balance == old(account.balance) on reject` 被违反。仅保存可变引用不足以获得快照守护证据 |
| 矛盾的入口；无正常出口；求解超时 | 矛盾定位到关联条款；合法入口下已证 `Never` 与显式正常 `ensure` 冲突时报错；超时记录缺口 |
| 一个性质经过四个分支 | 能证的分支保留证明，两个失败分支分别给出反例，未知调用分支列出缺口。发现首个反例后仍交付其他路径的结果 |
| 有界依赖只覆盖金额 0..100；另一约束依赖未经审计的第三方调用 | 金额 101 不继承该有界证明；仅依赖该调用的性质展示 unsafe 路径、理由和审计状态。修改受信任区域使旧审计失效 |
| 自举：目标 `proved`、实际 `runtime_checked`、预算 1；必要依赖间接使用 unsafe | 前者报告不足；后者可沿依赖定位到原始声明。修改比较边界或丢弃间接依赖，可由独立样例和对真实实现的检查发现 |
| 账本初始余额为负；合法初态后先关闭再提款成功 | 第一例为零步不变量反例。第二例对禁止成功提款的模块行为性质给出两步轨迹；若只声明调用方前提，则定位其调用点义务 |
| 转账分两步，转入前总额临时下降 | 默认全状态性质给出中间反例；操作出入口性质可以保持。人工合并为原子步骤时，报告展示对应假设 |
| 有限模型中，请求持续就绪，执行一步即可完成 | 默认公平模型完成活性检查并报告范围；关闭公平性后展示可无限跳过该请求的循环轨迹 |
| 保留默认公平性但漏掉入队 | 请求永远无法就绪，仍应产生未完成的活性反例。仅模拟或超时不得给出全有限模型的检查完成结论 |

## 14. 现有工具与复用建议

检索时间：2026-11-27。以下结论关注可复用能力，不将研究原型等同于成熟生产工具。

### 14.1 直接相关的工具

| 工具 | 已具备的相关能力 | 与本设计的主要差距 |
| --- | --- | --- |
| [Quint](https://quint-lang.org/) | 基于 TLA 的工程化规约语言，具有类型与效果系统、模块、状态动作、REPL、模拟、模型检查器集成和反例轨迹；Quint Connect 支持模型驱动测试 | 与 Module IR／Machine IR 后半段高度重叠，适合作为首选协议后端；不负责 Python／TypeScript AST 提取、抽象单元选择、模型与实现的一致性、证据降级及 unsafe 信任门控 |
| [VeriPy](https://github.com/astrio-labs/veripy) | Typed Python、源码旁注释、Dafny 与 Lean 双后端、CrossHair 反例搜索、运行时 Guard、差分执行、显式依赖和假设、版本兼容性检查 | 最接近整体设想的研究原型；但公开论文明确说明 Dafny 与 Lean 使用独立 AST 编码器，没有后端中立 IR；不覆盖 TypeScript、TLA+ 协议后端及本文的降级预算 |
| [Nagini](https://github.com/marcoeilers/nagini) | 静态类型 Python、源码契约、循环不变量、基于 Viper 的模块化演绎验证 | 更偏完整静态验证器；不提供本项目的双语言、多证据门控及 TLA+/Lean4 双目标 |
| [CrossHair](https://crosshair.readthedocs.io/en/latest/related_work.html) | 对 Python 契约做符号／具体混合执行，使用 SMT 搜索反例，使用方式接近尽力型 Lint | 擅长找反例，通常不能一般性证明；不承担模块协议、统一 IR 和证据策略 |
| [PastaLean](https://arxiv.org/abs/2610.34205) | 从 Python AST 确定性生成 Lean，支持源码内契约、类型推断和尽力证明 | 是 Python→Lean 研究路线；不覆盖 TypeScript、TLA+ 和统一降级策略 |
| [coq-of-ts](https://github.com/formal-land/coq-of-ts) / [TypeScript verification](https://formal.land/docs/verification/typescript) | 使用 TypeScript 编译器 API，将纯函数式 TypeScript 子集翻译为 Rocq | 官方仍标为开发中，并允许翻译近似；不是可直接承载本项目的成熟双语言基础设施 |
| [Strata](https://github.com/strata-org/Strata) | Lean4 上的可扩展分析平台，具有 Laurel 中间验证语言和 Python 前端 | 值得优先评估作为 Function IR 或验证基础设施；本身不等于本设计的 TypeScript 前端、Machine IR、证据门控与 Lint 工作流 |

### 14.2 可借鉴的基础设施与工程路线

- [Viper](https://viper.ethz.ch/tutorial/) 提供面向权限、堆和并发的中间验证语言及两类 SMT 后端；Nagini 是其 Python 前端之一。若后续重点是可变堆和权限，优先评估复用 Viper，而不是自行实现一套堆逻辑。
- [Why3／Boogie 系列](https://arxiv.org/abs/1601.00516) 证明中间验证语言和多后端分派是成熟路线。Why3 尤其适合复用多求解器与交互式证明器分派，但协议状态机、TLA+ 时序和本文的模块证据仍需单独设计。
- [SPARK 的证明与测试组合](https://docs.adacore.com/hilite-docs/html/ug/gnattest.html) 展示了在部分代码上证明、在其他部分测试，并用运行时检查验证证明假设的工程方式。其分级采用思路值得借鉴，但 Ada 工具链不能直接复用到 Python／TypeScript。

### 14.3 复用结论

如果先做单点原型，可以按需求优先试用现有工具：

1. 希望以低噪音方式寻找契约反例：先试 CrossHair；
2. 希望做模块化静态验证：评估 Nagini；
3. 希望保留 Python 源码、接入 Dafny／Lean、Guard 和假设报告：优先评估 VeriPy；
4. 希望研究 Python 到 Lean 的确定性翻译：评估 PastaLean；
5. 希望复用可扩展 IR 和 Python 分析基础：评估 Strata；
6. 希望检查模块状态机、协议、不变量和交错行为：优先评估 Quint，并按性质选择 Apalache 或 TLC。

如果目标是本文完整组合——Python 与 TypeScript 双前端、函数与模块双验证单元、SMT／Quint／TLA+／Lean4 多后端、统一降级预算和 Lint 式反例交付——目前没有检索到可直接替代的现成工具。

因此，更合理的实现策略不是从零编写所有验证器，而是：

- 复用现有前端、SMT、Quint／TLA+、Lean4 和运行时检查能力；
- 协议验证优先复用 Quint 的规约工具链、模拟与模型检查器集成，不重写一套类似开发环境；
- 优先评估 VeriPy 的假设报告与 Guard、Strata 的 IR、CrossHair 的反例搜索；
- 自己实现的部分集中在统一类型派生、源码到 Module IR／Machine IR 的提取与绑定、证据门控、源码映射和多语言 Lint 交互上。

## 15. 总结

默认交付单位是可操作的反例和边界清楚的保障，而不是证明数量。函数契约、文件级不变量、模块状态机和系统时序性质都是按需加入的入口；统一类型派生、IR、后端分派和证据组合始终由工具负责。
