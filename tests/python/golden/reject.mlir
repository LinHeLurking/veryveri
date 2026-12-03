module {
  func.func @refusal_specs(%arg0: !vv.int) attributes {vv.property = "rejection contracts are analysed through their callees"} {
    %0 = vv.call @accepts(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/reject/refusals.verify.py":7:5)
    %1 = vv.call @wrong_reject(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/reject/refusals.verify.py":8:5)
    %2 = vv.call @never_rejects(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/reject/refusals.verify.py":9:5)
    return loc("tests/python/fixtures/reject/refusals.verify.py":9:5)
  } loc("tests/python/fixtures/reject/refusals.verify.py":6:1)

  func.func @accepts(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/reject/refusals.py":8:6)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/reject/refusals.py":8:6)
    vv.require %1 {on_reject} loc("tests/python/fixtures/reject/refusals.py":8:1)
    vv.guard %1 {kind = "entry", failure = "reject"} loc("tests/python/fixtures/reject/refusals.py":12:5)
    %2 = vv.int.const 0 loc("tests/python/fixtures/reject/refusals.py":10:5)
    %3 = vv.cmp %arg0, %2 {predicate = "slt"} : !vv.int, !vv.int loc("tests/python/fixtures/reject/refusals.py":10:5)
    vv.ensure %3 {on = "reject"} loc("tests/python/fixtures/reject/refusals.py":10:1)
    vv.ensure %1 result %arg0 : !vv.int loc("tests/python/fixtures/reject/refusals.py":9:1)
    return %arg0 : !vv.int loc("tests/python/fixtures/reject/refusals.py":14:5)
  } loc("tests/python/fixtures/reject/refusals.py":4:1)

  func.func @wrong_reject(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/reject/refusals.py":21:6)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/reject/refusals.py":21:6)
    vv.require %1 {on_reject} loc("tests/python/fixtures/reject/refusals.py":21:1)
    vv.guard %1 {kind = "entry", failure = "reject"} loc("tests/python/fixtures/reject/refusals.py":25:5)
    %2 = vv.int.const 0 loc("tests/python/fixtures/reject/refusals.py":23:5)
    %3 = vv.cmp %arg0, %2 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/reject/refusals.py":23:5)
    vv.ensure %3 {on = "reject"} loc("tests/python/fixtures/reject/refusals.py":23:1)
    vv.ensure %1 result %arg0 : !vv.int loc("tests/python/fixtures/reject/refusals.py":22:1)
    return %arg0 : !vv.int loc("tests/python/fixtures/reject/refusals.py":27:5)
  } loc("tests/python/fixtures/reject/refusals.py":17:1)

  func.func @never_rejects(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/reject/refusals.py":34:6)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/reject/refusals.py":34:6)
    vv.require %1 {on_reject} loc("tests/python/fixtures/reject/refusals.py":34:1)
    %2 = vv.int.const 0 loc("tests/python/fixtures/reject/refusals.py":36:5)
    %3 = vv.cmp %arg0, %2 {predicate = "slt"} : !vv.int, !vv.int loc("tests/python/fixtures/reject/refusals.py":36:5)
    vv.ensure %3 {on = "reject"} loc("tests/python/fixtures/reject/refusals.py":36:1)
    vv.ensure %1 result %arg0 : !vv.int loc("tests/python/fixtures/reject/refusals.py":35:1)
    return %arg0 : !vv.int loc("tests/python/fixtures/reject/refusals.py":38:5)
  } loc("tests/python/fixtures/reject/refusals.py":30:1)
}
