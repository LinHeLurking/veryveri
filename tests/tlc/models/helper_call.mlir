// The modelled subset beyond the acceptance cases: an operation whose body calls
// another analysed function and multiplies.
//
// `transfer` moves `scale(1)` units, where `scale` is a second function in the
// same module.  The call is part of the same atomic step (DESIGN §7.2.1), so the
// generated action contains the inlined expression instead of a call.

func.func @scale(%value: !vv.int) -> !vv.int {
  %two = vv.int.const 2
  %scaled = vv.mul %value, %two : !vv.int
  return %scaled : !vv.int
}

func.func @transfer(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %zero = vv.int.const 0
  %positive = vv.cmp %debit, %zero {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %positive
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %amount = vv.call @scale(%one) : (!vv.int) -> !vv.int
  %debitAfter = vv.sub %debit, %amount : !vv.int
  %creditAfter = vv.add %credit, %amount : !vv.int
  %next = vv.construct(%debitAfter, %creditAfter) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int>
}

vv.model @ledger : !vv.record<debit: !vv.int, credit: !vv.int> {
  vv.init {
    %two = vv.int.const 2
    %zero = vv.int.const 0
    %state = vv.construct(%two, %zero) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
    vv.yield %state : !vv.record<debit: !vv.int, credit: !vv.int>
  }
  vv.operation @transfer = @transfer
  vv.invariant "BalancesConserved" {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %sum = vv.add %debit, %credit : !vv.int
    %two = vv.int.const 2
    %ok = vv.cmp %sum, %two {predicate = "eq"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
}
