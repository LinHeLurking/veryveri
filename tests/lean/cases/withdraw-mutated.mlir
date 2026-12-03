// docs/DESIGN.md §12 acceptance mutation: the debit is implemented as an
// addition.  The property must produce a counterexample, with the concrete
// input and the observation's source location.
func.func @withdraw_bug(%account: !vv.record<balance: !vv.int, status: !vv.string>, %amount: !vv.int) -> !vv.record<balance: !vv.int, status: !vv.string> {
  %zero = vv.int.const 0
  %ge = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ge loc("ledger_bug.py":10:5)
  %bal = vv.field %account {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int
  %new = vv.add %bal, %amount : !vv.int
  %expected = vv.sub %bal, %amount : !vv.int
  %status = vv.field %account {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string
  %result = vv.construct(%new, %status) {fields = ["balance", "status"]} : (!vv.int, !vv.string) -> !vv.record<balance: !vv.int, status: !vv.string>
  %bal2 = vv.field %result {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int
  %eqBal = vv.cmp %bal2, %expected {predicate = "eq"} : !vv.int, !vv.int
  vv.ensure %eqBal result %result : !vv.record<balance: !vv.int, status: !vv.string> loc("ledger_bug.py":16:5)
  return %result : !vv.record<balance: !vv.int, status: !vv.string>
}
