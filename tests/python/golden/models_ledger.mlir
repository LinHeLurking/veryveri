module {
  vv.model @ledger : !vv.record<debit: !vv.int, credit: !vv.int> {
    vv.init {
      %0 = vv.int.const 1 loc("tests/python/fixtures/models/ledger.verify.py":4:37)
      %1 = vv.int.const 0 loc("tests/python/fixtures/models/ledger.verify.py":4:47)
      %2 = vv.construct(%0, %1) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger.verify.py":4:22)
      vv.yield %2 : !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger.verify.py":4:22)
    } loc("tests/python/fixtures/models/ledger.verify.py":4:22)
    vv.operation @transfer = @transfer loc("tests/python/fixtures/models/ledger.verify.py":5:5)
    vv.operation @read_balance = @read_balance loc("tests/python/fixtures/models/ledger.verify.py":6:5)
    vv.invariant "invariant" {
    ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
      %0 = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int loc("tests/python/fixtures/models/ledger.verify.py":7:27)
      %1 = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int loc("tests/python/fixtures/models/ledger.verify.py":7:37)
      %2 = vv.add %0, %1 : !vv.int loc("tests/python/fixtures/models/ledger.verify.py":7:27)
      %3 = vv.int.const 1 loc("tests/python/fixtures/models/ledger.verify.py":7:49)
      %4 = vv.cmp %2, %3 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/models/ledger.verify.py":7:49)
      vv.yield %4 : i1 loc("tests/python/fixtures/models/ledger.verify.py":7:5)
    } loc("tests/python/fixtures/models/ledger.verify.py":7:5)
  } loc("tests/python/fixtures/models/ledger.verify.py":4:1)

  func.func @transfer(%arg0: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
    %0 = vv.field %arg0 {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int loc("tests/python/fixtures/models/ledger_model.py":13:8)
    %1 = vv.int.const 0 loc("tests/python/fixtures/models/ledger_model.py":13:18)
    %2 = vv.cmp %0, %1 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/models/ledger_model.py":13:18)
    %3 = scf.if %2 -> (!vv.record<debit: !vv.int, credit: !vv.int>) {
      %4 = vv.field %arg0 {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int loc("tests/python/fixtures/models/ledger_model.py":14:19)
      %5 = vv.int.const 1 loc("tests/python/fixtures/models/ledger_model.py":14:29)
      %6 = vv.sub %4, %5 : !vv.int loc("tests/python/fixtures/models/ledger_model.py":14:19)
      %7 = vv.field %arg0 {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int loc("tests/python/fixtures/models/ledger_model.py":15:20)
      %8 = vv.int.const 1 loc("tests/python/fixtures/models/ledger_model.py":15:31)
      %9 = vv.add %7, %8 : !vv.int loc("tests/python/fixtures/models/ledger_model.py":15:20)
      %10 = vv.construct(%6, %9) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger_model.py":13:5)
      scf.yield %10 : !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger_model.py":13:5)
    } else {
      scf.yield %arg0 : !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger_model.py":13:5)
    } loc("tests/python/fixtures/models/ledger_model.py":13:5)
    return %3 : !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger.verify.py":5:5)
  } loc("tests/python/fixtures/models/ledger_model.py":12:1)

  func.func @read_balance(%arg0: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
    %0 = vv.field %arg0 {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int loc("tests/python/fixtures/models/ledger_model.py":19:12)
    return %arg0 : !vv.record<debit: !vv.int, credit: !vv.int> loc("tests/python/fixtures/models/ledger_model.py":19:5)
  } loc("tests/python/fixtures/models/ledger_model.py":18:1)
}
