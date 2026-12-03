# veryveri v0.1-snapshot

VeryVeri 让开发者在 TypeScript 或 Python 测试里调用生产函数，用 `v.ensure` 写下必须成立的性质。`veryveri test` 绑定真实导入、保存源码和共同 IR，将逻辑性质交给 Lean 4，将有限状态模型交给 TLA+/TLC。报告按断言列出适用域、出口、证明依赖、反例和未知路径。

验证器必须从生产源码和原规约自动生成验证条件，由后端给出证明或反例，因为先读源码挑选输入再让求解器确认，只能说明预选的样例通过了核对。

## 运行原生验证测试

仓库构建使用 Node.js 20+，Python 前端使用 CPython 3.11+ 读取 AST。`setup:tools` 安装 TLC 2.19，`setup:lean` 使用 elan 安装固定的 Lean 4.36.0 工具链。

```sh
npm ci
npm run setup:tools
npm run setup:lean
node dist/cli.js test examples/properties/ts examples/properties/python --out .veryveri/properties
node dist/cli.js show .veryveri/properties/report.json --claim 'delivery has distinct IDs'
```

TypeScript 用 `import { v } from 'veryveri'`，Python 用 `from veryveri import v`。在外部 Python 项目中可用 `python3 -m pip install /path/to/veryveri` 安装宿主库。下面的示例保存输入列表的快照，要求生产函数的返回值等于按元素对比较 ID 的结果。

```python
from veryveri import v
from batch import Row, unique_ids

@v.property('unique_ids agrees with pairwise ID comparisons')
def unique_ids_spec(rows: list[Row]):
    before = v.snapshot(rows)
    result = unique_ids(rows)
    distinct = all(before[i]['id'] != before[j]['id']
                   for i in range(len(before)) for j in range(i + 1, len(before)))
    v.ensure(result == distinct)
```

`veryveri test` 静态读取测试和生产模块的 AST。默认模式为 `symbolic`，`all` 兼容同一条验证路径。验证时不会导入用户模块或调用测试回调。`runtime_checked` 要求源码路径上有匹配的 `assert`、`raise` 或 `throw` 守护；`bounded_proved` 来自 TLA+ 有限状态模型的 TLC 检查；`proved` 来自 Lean 4 内核对生成定理的检查。无法翻译或未完成的性质报告 `unknown`。

`test` 发现违反性质返回 1，参数或执行框架错误返回 2。CI 可读取报告中的 `effective_level`、`completion` 和未覆盖路径。[IR、证明重放与验收示例](docs/native-properties.md)

## 安装和第一次检查

在仓库根目录运行以下命令。构建需要 Node.js 20 或更新版本与 npm。TLC 安装脚本需要 Java 11+、curl 和 sha256sum。运行 Lean 检查需要 elan。

```sh
npm ci
npm run setup:tools
npm run setup:lean
node dist/cli.js check examples/functions/withdraw.py examples/functions/withdraw.ts --out .veryveri/withdraw --details
node dist/cli.js show .veryveri/withdraw/report.json --claim withdraw
```

源码构建后使用 `npm link` 可以直接运行 `veryveri check`。已下载发行包的项目可运行 `npm install ./veryveri-0.1.0-snapshot.tgz`，再按需执行 `npm --prefix node_modules/veryveri run setup:tools` 和 `npm --prefix node_modules/veryveri run setup:lean`，然后运行 `npx veryveri check`。TLC 安装脚本校验 JAR 的 SHA-256。已有安装可通过 `VERYVERI_TLC_JAR` 指定 TLC JAR。

`check` 接受文件和目录。省略路径时递归扫描当前目录，跳过依赖、构建和本次输出目录。Python 文件通过解释器的 `ast` 模块读取，用户代码无需导入。契约使用 Python docstring 或 TypeScript 的 `/** @contract ... */` 注释。`check` 也将支持的普通函数正常返回 `ensure` 契约交给 Lean 检查。异常出口和超出支持范围的源码会报告 `unknown`，生产守护单独作静态判定，有限状态机交给 TLC。示例中包含条件、不可变记录更新、状态枚举和逐条后置条件。[Python 提款样例](examples/functions/withdraw.py) · [TypeScript 提款样例](examples/functions/withdraw.ts)

## 查看证据

默认摘要统计每类结果，并显示失败位置和具体输入。`--details` 展示逐条性质与路径，`--json` 输出机器可读报告。`show` 使用指定历史报告，可按完整 claim ID、源码符号或函数名称筛选。`check` 和 `show` 成功写出或读取报告时返回 0，参数、文件或运行错误返回 2。CI 可读取每条证据的 `policy_result` 决定是否阻断。

每个输出目录有一个当前报告 `report.json` 和按内容散列命名的历史报告。报告的 `sources` 保存每个分析文件的内容摘要和原文引用。`ir_artifact` 指向版本化的前端 IR，`artifacts` 列出每个归档文件的 SHA-256。`backend_artifact` 相对报告目录解析，Lean 证据可定位生成的定理和重放归档，模块证据指向包含 `.tla`、`.cfg`、TLC 输出及源码映射引用的清单。复制历史报告时一并复制同目录的 `artifacts/`。

`own_level` 记录本条性质的证据，`effective_level` 纳入实际使用的依赖。完整的显式信任声明获准后显示为 `policy_result: unsafe`，两个等级字段均为 `null`。依赖它的调用方可获得自己的后端证明。默认摘要和 `show --claim` 都会列出 `risk_paths` 中通往每个 `unsafe` 声明的 claim ID 链、源码位置和审计状态。`completion`、`bounds`、`coverage_gaps` 和 `stop_reason` 描述结论适用的范围。有限状态机的时序通过意味着 TLC 在所列边界和公平性假设下完成检查。

## 配置

CLI 读取当前目录的 `veryveri.json`，也支持 `--config FILE`。下面是默认配置的示例，`targets` 展示一项目标级覆盖。

```json
{
  "bounds": [-8, 8],
  "max_downgrade": 1,
  "asserts": true,
  "fairness": true,
  "timeout_ms": 15000,
  "max_states": 100000,
  "max_depth": 100,
  "trust": "allow",
  "audits": {},
  "targets": {"withdraw": {"bounds": {"amount": [0, 100]}}}
}
```

`bounded_proved` 要求 TLC 检查从源码生成的有限状态模型。宿主样例的通过次数不产生证据；`runtime_checked` 要求静态确认生产代码具有相应守护。`bounds` 使用闭区间。函数可在契约中指定 `verify: bounded_proved` 和 `bounds: amount=0..100`。`max_downgrade` 按 `proved`、`bounded_proved`、`runtime_checked` 三档计算。`trust` 可取 `allow`、`approved` 或 `deny`。`approved` 模式按 `audits` 中的源码符号查找已审计的摘要，受信任实现或契约发生变化时重新判定。`asserts: false` 对应 Python 优化环境。`fairness: false` 可关闭模块规约中就绪任务的弱公平调度假设。

## 验证入口

| 命令 | 检查内容 |
| --- | --- |
| `npm test` 和 `npm run acceptance` | 前端、后端、证据组合和 CLI 回归与端到端验收。 |
| `npm run bootstrap` | 重放双语 Lean 证明，核对 TLC 的可达见证、不变量及转账反例，并检查生产证据汇总函数。 |
| `node dist/cli.js check examples/machines --out .veryveri/machines --details` | 初态及操作边界、中间状态、逐任务公平性和活性环。 |

## 发布证据

`npm run snapshot` 运行完整测试、自举和两种公平性配置的模型检查，在 `.veryveri/release` 生成证据包、索引和 `unknowns.csv`。可用 `npm run snapshot -- --out DIR` 选择输出目录。索引包含源码、归档制品的 SHA-256 和两份测试日志的通过数。仓库中随附的历史快照使用当时的工具和源码生成，旧报告及 SMT 查询可离线审阅。[历史索引](evidence/snapshot.json) · [历史证据包](evidence/v0.1-snapshot-evidence.tar.gz)

```sh
mkdir -p .veryveri/release
tar -xzf evidence/v0.1-snapshot-evidence.tar.gz -C .veryveri/release
node dist/cli.js show .veryveri/release/snapshot/bootstrap/mutant-budget/report.json --claim withinBudget
```

`npm run bootstrap` 单独在 `.veryveri/bootstrap` 写入本次报告。转账模型的反例展示借记完成而贷记尚未发生的中间状态；原子转账模型则给出在其操作边界上的守恒证据。[函数验收](tests/acceptance/functions.test.mjs) · [时序验收](tests/acceptance/machines.test.mjs) · [模块语法及模型样例](examples/machines/README.md)

查看本仓库的自检结果：

```sh
npm run bootstrap
node dist/cli.js show .veryveri/bootstrap/finalizer/report.json --claim finalizeEvidence
node dist/cli.js show .veryveri/bootstrap/finalizer/native/report.json --claim 'finalizer retains inherited trust paths'
```

静态扫描会给出它在源码里遇到的覆盖缺口。`show --claim carriesTrust` 可以查看信任传播规则的返回契约及 Lean 检查结果。自举将真实 `finalizeEvidence` 的行顺序、依赖等级可用性、违规优先级和信任路径提交给通用符号后端。当前四项均为 `unknown`。[依赖图自检](examples/properties/evidence/README.md)

`show --claim` 会按函数名、源码行和证据等级展开已有依赖。若一次调用因被调函数的某条可达路径无法分析而中断，报告还会沿调用列出阻断位置和原因。

协议后端采用设计文档第 12 节保留的直接 TLA+ → TLC 路径。第 13 节的活性用例需要在同一有限模型上切换弱公平性、检查无限行为并还原循环轨迹，TLC 可在同一份规约上提供这三项结果。原生测试入口的 Lean 4 后端可检查纯函数、记录序列和调用点定理；通用堆分析仍有待扩展。

每条结论的输入范围、环境假设和剩余缺口都在当次报告中。历史快照中的函数结论适用于快照绑定的实现和后端。[历史分析范围](docs/analysis-coverage.md) · [历史 unknown 清单](evidence/unknowns.csv) · [设计及验收表](docs/DESIGN.md#13-snapshot-验收用例)
