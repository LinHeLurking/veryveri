// A model that declares its own finite domain for one value.
//
// `amount` is declared to range over 0..100 by the optional `bounds` attribute
// of `vv.model`, so the exploration covers that domain and a bounded conclusion
// may state it.  `settled` is a boolean: finite by type, with no numeric range,
// so it contributes no bound.  The checker intersects the declared domain with
// the task's iteration bounds, and what it reports is that intersection — the
// range it actually explored.

func.func @fund(%s: !vv.record<amount: !vv.int, settled: i1>) -> !vv.record<amount: !vv.int, settled: i1> {
  %amount = vv.field %s {field = "amount"} : !vv.record<amount: !vv.int, settled: i1> -> !vv.int
  %limit = vv.int.const 100
  %room = vv.cmp %amount, %limit {predicate = "slt"} : !vv.int, !vv.int
  vv.require %room
  %settled = vv.field %s {field = "settled"} : !vv.record<amount: !vv.int, settled: i1> -> i1
  %one = vv.int.const 1
  %amountAfter = vv.add %amount, %one : !vv.int
  %next = vv.construct(%amountAfter, %settled) {fields = ["amount", "settled"]} : (!vv.int, i1) -> !vv.record<amount: !vv.int, settled: i1>
  return %next : !vv.record<amount: !vv.int, settled: i1>
}

func.func @settle(%s: !vv.record<amount: !vv.int, settled: i1>) -> !vv.record<amount: !vv.int, settled: i1> {
  %settled = vv.field %s {field = "settled"} : !vv.record<amount: !vv.int, settled: i1> -> i1
  %false = arith.constant false
  %open = vv.cmp %settled, %false {predicate = "eq"} : i1, i1
  vv.require %open
  %amount = vv.field %s {field = "amount"} : !vv.record<amount: !vv.int, settled: i1> -> !vv.int
  %true = arith.constant true
  %next = vv.construct(%amount, %true) {fields = ["amount", "settled"]} : (!vv.int, i1) -> !vv.record<amount: !vv.int, settled: i1>
  return %next : !vv.record<amount: !vv.int, settled: i1>
}

vv.model @ledger_amount attributes {bounds = {amount = array<i64: 0, 100>}} : !vv.record<amount: !vv.int, settled: i1> {
  vv.init {
    %zero = vv.int.const 0
    %false = arith.constant false
    %state = vv.construct(%zero, %false) {fields = ["amount", "settled"]} : (!vv.int, i1) -> !vv.record<amount: !vv.int, settled: i1>
    vv.yield %state : !vv.record<amount: !vv.int, settled: i1>
  }
  vv.operation @fund = @fund
  vv.operation @settle = @settle
  vv.invariant "WithinLimit" {
  ^bb0(%s: !vv.record<amount: !vv.int, settled: i1>):
    %amount = vv.field %s {field = "amount"} : !vv.record<amount: !vv.int, settled: i1> -> !vv.int
    %limit = vv.int.const 100
    %ok = vv.cmp %amount, %limit {predicate = "sle"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
}
