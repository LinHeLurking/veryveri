// A model with one implementation operation and one environment step.
//
// `drop_message` is declared with kind = "environment": the implementation does
// not perform it, so it takes part in Next but not in the fairness set.  It has
// a body here, so its effect on the model state is modelled exactly; only its
// scheduling is left open.  The atomicity premise covers `transfer`, not the
// environment step.

func.func @transfer(%s: !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
  %zero = vv.int.const 0
  %positive = vv.cmp %debit, %zero {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %positive
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
  %lost = vv.field %s {field = "lost"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %debitAfter = vv.sub %debit, %one : !vv.int
  %creditAfter = vv.add %credit, %one : !vv.int
  %next = vv.construct(%debitAfter, %creditAfter, %lost) {fields = ["debit", "credit", "lost"]} : (!vv.int, !vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>
}

func.func @drop_message(%s: !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> {
  %lost = vv.field %s {field = "lost"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
  %eight = vv.int.const 8
  %room = vv.cmp %lost, %eight {predicate = "slt"} : !vv.int, !vv.int
  vv.require %room
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %lostAfter = vv.add %lost, %one : !vv.int
  %next = vv.construct(%debit, %credit, %lostAfter) {fields = ["debit", "credit", "lost"]} : (!vv.int, !vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>
}

vv.model @ledger : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> {
  vv.init {
    %one = vv.int.const 1
    %zero = vv.int.const 0
    %state = vv.construct(%one, %zero, %zero) {fields = ["debit", "credit", "lost"]} : (!vv.int, !vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>
    vv.yield %state : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>
  }
  vv.operation @transfer = @transfer
  vv.operation @drop_message = @drop_message {kind = "environment"}
  vv.invariant "BalancesConserved" {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int, lost: !vv.int> -> !vv.int
    %sum = vv.add %debit, %credit : !vv.int
    %one = vv.int.const 1
    %ok = vv.cmp %sum, %one {predicate = "eq"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
}
