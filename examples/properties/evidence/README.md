# 证据依赖图自检

[原生属性](./finalizer.test.ts)直接接收生产签名的 `rows: Evidence[]` 和 `config: Config`，调用 `finalizeEvidence`。从仓库根目录运行：

```sh
node dist/cli.js test examples/properties/evidence/finalizer.test.ts --mode symbolic --out .veryveri/finalizer
```

四个断言描述正常返回时应满足的性质：

- 返回的 claim ID 数量和顺序与调用前相同。
- 一个节点有有效等级时，该等级等于它的自有等级与直接依赖的有效等级中最弱的一档。
- 原有反例或 `violated` 结果在汇总后仍为 `violated`，有效等级为空。
- 一个节点有有效等级时，它保留每条子节点信任路径，前缀是自身 ID，终点信任摘要相同。

当前四项均为 `unknown`。原生规约的输入包含可空等级、可选信任路径、词典和 `unknown` 字段。报告将具体的形参或表达式定位到源码。简单的纯 `every` / `some` 可翻译为 Lean 的 `List.all` / `List.any`；这里还涉及带索引的比较、块回调、`filter`、可空值和递归生产调用。

另可运行 `node dist/cli.js check src/evidence src/ir.ts --out .veryveri/finalizer-static`，独立检查生产函数上的长度后置条件。`npm run bootstrap` 将生产汇总函数与信任传播规则的证据写入 `.veryveri/bootstrap/finalizer`，并在其 `native` 子目录保存四项原生性质的结果。每个已由 Lean 证明的目标带有可重放的定理；超出支持范围的目标附有诊断。
