// docs/DESIGN.md §4.1: `withdraw` on the Account record.  The observation is
// the pair (result.balance == account.balance - amount,
//             result.status  == account.status).
func.func @withdraw(%account: !vv.record<balance: !vv.int, status: !vv.string>, %amount: !vv.int) -> !vv.record<balance: !vv.int, status: !vv.string> {
  %zero = vv.int.const 0
  %ge = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ge loc("ledger.py":10:5)
  %bal = vv.field %account {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int
  %new = vv.sub %bal, %amount : !vv.int
  %status = vv.field %account {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string
  %result = vv.construct(%new, %status) {fields = ["balance", "status"]} : (!vv.int, !vv.string) -> !vv.record<balance: !vv.int, status: !vv.string>
  %bal2 = vv.field %result {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int
  %status2 = vv.field %result {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string
  %eqBal = vv.cmp %bal2, %new {predicate = "eq"} : !vv.int, !vv.int
  %eqStatus = vv.cmp %status2, %status {predicate = "eq"} : !vv.string, !vv.string
  %both = arith.andi %eqBal, %eqStatus : i1
  vv.ensure %both result %result : !vv.record<balance: !vv.int, status: !vv.string> loc("ledger.py":16:5)
  return %result : !vv.record<balance: !vv.int, status: !vv.string>
}
