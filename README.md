# veryveri v0.1-snapshot

veryveri 从 Python AST 和 TypeScript 编译器的类型与符号生成带源码位置的验证问题。函数检查发送 SMT-LIB 给 Z3，有限状态机检查生成 TLA+ 规约和 TLC 配置。一次运行可以同时给出已验证的路径、具体反例和覆盖缺口。

## 安装和第一次检查

在仓库根目录运行以下命令。构建需要 Node.js 20 或更新版本与 npm。后端安装脚本面向有 Python 3.10+、venv、Java 11+、curl 和 sha256sum 的 Linux 环境。

```sh
npm ci
npm run setup:tools
node dist/cli.js check examples/functions/withdraw.py examples/functions/withdraw.ts --out .veryveri/withdraw --details
node dist/cli.js show .veryveri/withdraw/report.json --claim withdraw
```

源码构建后使用 `npm link` 可以直接运行 `veryveri check`。已下载发行包的项目可运行 `npm install ./veryveri-0.1.0-snapshot.tgz`，再执行 `npm --prefix node_modules/veryveri run setup:tools` 和 `npx veryveri check`。项目也可通过 `VERYVERI_Z3` 指定 Z3 可执行文件，通过 `VERYVERI_TLC_JAR` 指定 TLC JAR。安装脚本固定 Z3 4.13.4 和 TLC 2.19，并校验 JAR 的 SHA-256。

`check` 接受文件和目录。省略路径时递归扫描当前目录，跳过依赖、构建和本次输出目录。Python 文件通过解释器的 `ast` 模块读取，用户代码无需导入。契约使用 Python docstring 或 TypeScript 的 `/** @contract ... */` 注释。示例中包含条件、不可变记录更新、状态枚举和逐条后置条件。[Python 提款样例](examples/functions/withdraw.py) · [TypeScript 提款样例](examples/functions/withdraw.ts)

## 查看证据

默认摘要统计每类结果，并显示失败位置和具体输入。`--details` 展示逐条性质与路径，`--json` 输出机器可读报告。`show` 使用指定历史报告，可按完整 claim ID、源码符号或函数名称筛选。退出码 0 表示报告成功生成，退出码 2 表示参数、文件或运行错误。CI 可读取每条证据的 `policy_result` 决定是否阻断。

每个输出目录有一个当前报告 `report.json` 和按内容散列命名的历史报告。报告的 `sources` 保存每个分析文件的内容摘要和原文引用。`ir_artifact` 指向版本化的前端 IR，`artifacts` 列出每个归档文件的 SHA-256。`backend_artifact` 相对报告目录解析，函数证据可定位实际的 SMT 查询，模块证据指向包含 `.tla`、`.cfg`、TLC 输出及源码映射引用的清单。复制历史报告时一并复制同目录的 `artifacts/`。

`own_level` 记录本条性质的证据，`effective_level` 纳入实际使用的依赖。`risk_paths` 保存从当前性质到受信任声明的 claim ID 链以及审计摘要。`completion`、`bounds`、`coverage_gaps` 和 `stop_reason` 描述结论适用的范围。有限状态机的时序通过意味着 TLC 在所列边界和公平性假设下完成检查。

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

`bounds` 使用闭区间。函数可在契约中指定 `verify: bounded_proved` 和 `bounds: amount=0..100`。`max_downgrade` 按 `proved`、`bounded_proved`、`runtime_checked` 三档计算。`trust` 可取 `allow`、`approved` 或 `deny`。`approved` 模式按 `audits` 中的源码符号查找已审计的摘要，受信任实现或契约发生变化时重新判定。`asserts: false` 对应 Python 优化环境。`fairness: false` 可关闭模块规约中就绪任务的弱公平调度假设。

## 验证和里程碑

| 里程碑 | 可运行入口 | 检查内容 |
| --- | --- | --- |
| M1 | `node --test tests/cli.test.mjs` | 对无契约函数执行 CLI，定位零分母，修复后重查并打开修复前的历史反例 |
| M2 | `npm run acceptance` | 双语提款、零边界变异、拒绝和快照、捕获断言、关闭断言与四条分支 |
| M3 | `npm run bootstrap` | 用 SMT 检查降级与信任规则，在三节点依赖图上穷举运行真实的证据汇总函数，并用变异副本核对反例 |
| M4 | `node dist/cli.js check examples/machines --out .veryveri/machines --details` | 初态及操作边界、到达步骤、中间状态、逐任务公平性和活性环 |
| M5 | `npm test` 和 `npm run acceptance` | 前端、后端、证据门控和 CLI 的回归与端到端验收 |

## 发布证据

`npm run snapshot` 重新运行模拟项目、两种公平性配置、自举变异和函数验收，然后校验所有归档文件的 SHA-256。发布索引按场景给出报告路径、状态计数和源码清单，并记录 `unit.tap` 和 `acceptance.tap` 两份测试日志的通过数与摘要。解开证据包后，可离线审阅报告。以下命令展示降级边界变异命中的源码、输入和实际查询。[发布索引](evidence/snapshot.json) · [证据包](evidence/v0.1-snapshot-evidence.tar.gz)

```sh
mkdir -p .veryveri/release
tar -xzf evidence/v0.1-snapshot-evidence.tar.gz -C .veryveri/release
node dist/cli.js show .veryveri/release/snapshot/bootstrap/mutant-budget/report.json --claim withinBudget
```

`npm run bootstrap` 单独生成可直接打开的 `evidence/bootstrap/` 目录。`tests/acceptance` 中的测试使用临时项目，双语样例还在 Python 与 Node.js 中执行小域输入，独立核对实现的实际输出。[函数验收](tests/acceptance/functions.test.mjs) · [时序验收](tests/acceptance/machines.test.mjs) · [模块语法及模型样例](examples/machines/README.md)

查看本仓库的自检结果：

```sh
npm run bootstrap
node dist/cli.js show evidence/bootstrap/finalizer/report.json --claim finalizeEvidence
node dist/cli.js show evidence/bootstrap/mutant-propagation/report.json --claim finalizeEvidence
```

静态扫描会给出它在源码里遇到的覆盖缺口。对实际使用的等级判定函数，`show --claim gradeEvidence` 会显示它依赖的预算规则及证明。自举另从归档源码编译并执行 `finalizeEvidence`，穷举三个节点间三条可选前向边、每个节点的三个证据等级、两种输入顺序、三档预算和叶节点是否受信任，共 2,592 组。每组核对所有节点的有效等级、门控结果和信任路径。报告保存输入范围、检查程序和结果。故意丢弃间接路径的副本会给出具体依赖图及预期和实际路径。此项有界结论仅覆盖报告列出的图和配置。

`show --claim` 会按函数名、源码行和证据等级展开已有依赖。若一次调用因被调函数的某条可达路径无法分析而中断，报告还会沿调用列出阻断位置和原因。

协议后端采用设计文档第 12 节保留的直接 TLA+ → TLC 路径。第 13 节的活性用例需要在同一有限模型上切换弱公平性、检查无限行为并还原循环轨迹，TLC 可在同一份规约上提供这三项结果。Lean4 和通用堆分析属于设计文档列出的后续范围。

函数验证还支持字符串拼接、IEEE 754 双精度数、有界数组、部分类型守护、局部集合读写、有限循环与递归，以及顺序等待的返回和拒绝。可在规约中用 `bounds: xs.length=0..3` 指定数组长度。每条结论的输入范围、环境假设和剩余缺口都在报告中。[真实函数与反例](docs/analysis-coverage.md) · [当前仓库全部 unknown](evidence/unknowns.csv) · [设计及验收表](docs/DESIGN.md#13-snapshot-验收用例)
