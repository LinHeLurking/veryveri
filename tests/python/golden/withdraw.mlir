module {
  func.func @withdraw_spec(%arg0: !vv.record<balance: !vv.int, status: !vv.string>, %arg1: !vv.int) attributes {vv.property = "withdraw preserves account status and debits the amount"} {
    %0 = vv.field %arg0 {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string loc("tests/python/fixtures/ledger/withdraw.verify.py":7:15)
    %1 = vv.string.const "active" loc("tests/python/fixtures/ledger/withdraw.verify.py":7:33)
    %2 = vv.cmp %0, %1 {predicate = "eq"} : !vv.string, !vv.string loc("tests/python/fixtures/ledger/withdraw.verify.py":7:33)
    vv.require %2 loc("tests/python/fixtures/ledger/withdraw.verify.py":7:5)
    %3 = vv.int.const 0 loc("tests/python/fixtures/ledger/withdraw.verify.py":8:15)
    %4 = vv.cmp %3, %arg1 {predicate = "sle"} : !vv.int, !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":8:20)
    %5 = scf.if %4 -> (i1) {
      %6 = vv.field %arg0 {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":8:30)
      %7 = vv.cmp %arg1, %6 {predicate = "sle"} : !vv.int, !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":8:30)
      scf.yield %7 : i1 loc("tests/python/fixtures/ledger/withdraw.verify.py":8:15)
    } else {
      %8 = arith.constant false loc("tests/python/fixtures/ledger/withdraw.verify.py":8:15)
      scf.yield %8 : i1 loc("tests/python/fixtures/ledger/withdraw.verify.py":8:15)
    } loc("tests/python/fixtures/ledger/withdraw.verify.py":8:15)
    vv.require %5 loc("tests/python/fixtures/ledger/withdraw.verify.py":8:5)
    %9 = vv.call @withdraw(%arg0, %arg1) : (!vv.record<balance: !vv.int, status: !vv.string>, !vv.int) -> !vv.record<balance: !vv.int, status: !vv.string> loc("tests/python/fixtures/ledger/withdraw.verify.py":9:14)
    %10 = vv.field %9 {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":10:14)
    %11 = vv.field %arg0 {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":10:32)
    %12 = vv.sub %11, %arg1 : !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":10:32)
    %13 = vv.cmp %10, %12 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/ledger/withdraw.verify.py":10:32)
    vv.ensure %13 result %9 : !vv.record<balance: !vv.int, status: !vv.string> loc("tests/python/fixtures/ledger/withdraw.verify.py":10:5)
    %14 = vv.field %9 {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string loc("tests/python/fixtures/ledger/withdraw.verify.py":11:14)
    %15 = vv.field %arg0 {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string loc("tests/python/fixtures/ledger/withdraw.verify.py":11:31)
    %16 = vv.cmp %14, %15 {predicate = "eq"} : !vv.string, !vv.string loc("tests/python/fixtures/ledger/withdraw.verify.py":11:31)
    vv.ensure %16 result %9 : !vv.record<balance: !vv.int, status: !vv.string> loc("tests/python/fixtures/ledger/withdraw.verify.py":11:5)
    return loc("tests/python/fixtures/ledger/withdraw.verify.py":11:5)
  } loc("tests/python/fixtures/ledger/withdraw.verify.py":6:1)

  func.func @withdraw(%arg0: !vv.record<balance: !vv.int, status: !vv.string>, %arg1: !vv.int) -> !vv.record<balance: !vv.int, status: !vv.string> {
    %0 = vv.field %arg0 {field = "balance"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.int loc("tests/python/fixtures/ledger/ledger.py":12:37)
    %1 = vv.sub %0, %arg1 : !vv.int loc("tests/python/fixtures/ledger/ledger.py":12:37)
    %2 = vv.field %arg0 {field = "status"} : !vv.record<balance: !vv.int, status: !vv.string> -> !vv.string loc("tests/python/fixtures/ledger/ledger.py":12:12)
    %3 = vv.construct(%1, %2) {fields = ["balance", "status"]} : (!vv.int, !vv.string) -> !vv.record<balance: !vv.int, status: !vv.string> loc("tests/python/fixtures/ledger/ledger.py":12:12)
    return %3 : !vv.record<balance: !vv.int, status: !vv.string> loc("tests/python/fixtures/ledger/ledger.py":12:5)
  } loc("tests/python/fixtures/ledger/ledger.py":11:1)
}
