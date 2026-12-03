// Acceptance row "初始余额为 (1, 0)，检查余额总和": the same ledger model with the
// withdrawal and the deposit registered as two separate atomic operations.
//
// DESIGN §7.2.1: registering `transfer` as one operation makes the withdrawal and
// the deposit one atomic step, so the intermediate state never exists.  Here the
// developer declares `debit` and `credit` separately, so the state after the
// withdrawal is a state the model can observe: debit + credit == 1 fails there.
// The invariant is the same one the atomic `transfer` model satisfies at every
// operation boundary.
//
// `credit` is the second half of the same transfer, so it is enabled once the
// withdrawal has happened (debit == 0).  That ordering is the "transfer state"
// DESIGN §7.2.1 asks for when one transaction is split into two operations; it
// keeps the counterexample at the intermediate state instead of at an unrelated
// deposit.

func.func @debit(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %zero = vv.int.const 0
  %positive = vv.cmp %debit, %zero {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %positive
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %debitAfter = vv.sub %debit, %one : !vv.int
  %next = vv.construct(%debitAfter, %credit) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int>
}

func.func @credit(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %zero = vv.int.const 0
  %withdrawn = vv.cmp %debit, %zero {predicate = "sle"} : !vv.int, !vv.int
  vv.require %withdrawn
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %creditAfter = vv.add %credit, %one : !vv.int
  %next = vv.construct(%debit, %creditAfter) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int>
}

vv.model @ledger_split : !vv.record<debit: !vv.int, credit: !vv.int> {
  vv.init {
    %one = vv.int.const 1
    %zero = vv.int.const 0
    %state = vv.construct(%one, %zero) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
    vv.yield %state : !vv.record<debit: !vv.int, credit: !vv.int>
  }
  vv.operation @debit = @debit
  vv.operation @credit = @credit
  vv.invariant "BalancesConserved" {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %sum = vv.add %debit, %credit : !vv.int
    %one = vv.int.const 1
    %ok = vv.cmp %sum, %one {predicate = "eq"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
}
