// The ordinary early-return/join shape with a record: both branches produce a
// record and `^join` carries it as a block argument (the ledger.cpp shape).
func.func @adjust(%account: !vv.record<balance: !vv.int, status: !vv.string>, %active: i1, %amount: !vv.int) -> !vv.record<balance: !vv.int, status: !vv.string> {
  cf.cond_br %active, ^active, ^inactive loc("ledger.cpp":8:3)
^active:
  %balance = vv.field %account {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("ledger.cpp":9:12)
  %new = vv.sub %balance, %amount : !vv.int loc("ledger.cpp":9:12)
  %status = vv.field %account {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string loc("ledger.cpp":10:12)
  %updated = vv.construct(%new, %status) {fields = ["balance", "status"]} : (!vv.int, !vv.string) -> !vv.record<balance: !vv.int, status: !vv.string> loc("ledger.cpp":9:3)
  cf.br ^join(%updated : !vv.record<balance: !vv.int, status: !vv.string>) loc("ledger.cpp":11:3)
^inactive:
  cf.br ^join(%account : !vv.record<balance: !vv.int, status: !vv.string>) loc("ledger.cpp":13:3)
^join(%result: !vv.record<balance: !vv.int, status: !vv.string>):
  return %result : !vv.record<balance: !vv.int, status: !vv.string> loc("ledger.cpp":14:3)
}

func.func @join_caller(%account: !vv.record<balance: !vv.int, status: !vv.string>, %amount: !vv.int) -> !vv.int {
  %active = arith.constant true loc("ledger.cpp":20:15)
  %adjusted = vv.call @adjust(%account, %active, %amount) : (!vv.record<balance: !vv.int, status: !vv.string>, i1, !vv.int) -> !vv.record<balance: !vv.int, status: !vv.string> loc("ledger.cpp":20:12)
  %balance = vv.field %adjusted {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("ledger.cpp":21:12)
  %old = vv.field %account {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("ledger.cpp":21:20)
  %expected = vv.sub %old, %amount : !vv.int loc("ledger.cpp":21:20)
  %same = vv.cmp %balance, %expected {predicate = "eq"} : !vv.int, !vv.int loc("ledger.cpp":21:10)
  vv.ensure %same result %balance : !vv.int loc("ledger.cpp":21:3)
  return %balance : !vv.int loc("ledger.cpp":22:3)
}
