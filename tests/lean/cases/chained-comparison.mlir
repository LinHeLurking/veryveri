// `0 <= amount <= balance` lowers to an `scf.if` whose then-branch yields a
// comparison.  The condition must print as a well-formed Lean term
// (`decide (a ≤ b)`, not `decide a ≤ b`).
func.func @withdraw(%account: !vv.int, %amount: !vv.int) -> !vv.int {
  %result = vv.sub %account, %amount : !vv.int loc("ledger.py":5:12)
  return %result : !vv.int loc("ledger.py":5:5)
}

func.func @withdraw_spec(%account: !vv.int, %amount: !vv.int) {
  %zero = vv.int.const 0 loc("ledger.verify.py":9:15)
  %lower = vv.cmp %zero, %amount {predicate = "sle"} : !vv.int, !vv.int loc("ledger.verify.py":9:20)
  %chain = scf.if %lower -> (i1) {
    %upper = vv.cmp %amount, %account {predicate = "sle"} : !vv.int, !vv.int loc("ledger.verify.py":9:30)
    scf.yield %upper : i1 loc("ledger.verify.py":9:15)
  } else {
    %false = arith.constant false loc("ledger.verify.py":9:15)
    scf.yield %false : i1 loc("ledger.verify.py":9:15)
  } loc("ledger.verify.py":9:15)
  vv.require %chain loc("ledger.verify.py":9:5)
  %result = vv.call @withdraw(%account, %amount) : (!vv.int, !vv.int) -> !vv.int loc("ledger.verify.py":10:14)
  %expected = vv.sub %account, %amount : !vv.int loc("ledger.verify.py":11:24)
  %same = vv.cmp %result, %expected {predicate = "eq"} : !vv.int, !vv.int loc("ledger.verify.py":11:24)
  vv.ensure %same result %result : !vv.int loc("ledger.verify.py":11:5)
  return
}
