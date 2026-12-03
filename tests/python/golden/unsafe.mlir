module {
  func.func @unsafe_spec(%arg0: !vv.int) attributes {vv.property = "normalize keeps the sign of the input", vv.target = "unsafe_proved"} {
    vv.trust_scope attributes {contract = "ensure result >= value; ensure result >= 0", reason = "declared unsafe property", audit_status = "pending"} {
      %0 = vv.call @normalized(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":7:14)
      %1 = vv.cmp %0, %arg0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":8:24)
      vv.ensure %1 result %0 : !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":8:5)
      %2 = vv.int.const 0 loc("tests/python/fixtures/unsafe/unsafe.verify.py":9:24)
      %3 = vv.cmp %0, %2 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":9:24)
      vv.ensure %3 result %0 : !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":9:5)
      vv.yield
    } loc("tests/python/fixtures/unsafe/unsafe.verify.py":6:1)
    return loc("tests/python/fixtures/unsafe/unsafe.verify.py":9:5)
  } loc("tests/python/fixtures/unsafe/unsafe.verify.py":6:1)

  func.func @ordinary_spec(%arg0: !vv.int) attributes {vv.property = "ordinary property stays ordinary"} {
    %0 = vv.call @normalized(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":14:14)
    %1 = vv.int.const 0 loc("tests/python/fixtures/unsafe/unsafe.verify.py":15:24)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":15:24)
    vv.ensure %2 result %0 : !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":15:5)
    return loc("tests/python/fixtures/unsafe/unsafe.verify.py":15:5)
  } loc("tests/python/fixtures/unsafe/unsafe.verify.py":13:1)

  func.func @unsafe_with_gap(%arg0: !vv.int) attributes {vv.property = "the legacy loop is trusted", vv.target = "unsafe_proved"} {
    vv.trust_scope attributes {contract = "ensure result in (0, 1)", reason = "legacy code reviewed", audit_status = "pending"} {
      %0 = vv.call @legacy(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":20:14)
      %1 = vv.unsupported {what = "tuple literal"} : !vv.unknown loc("tests/python/fixtures/unsafe/unsafe.verify.py":21:24)
      %2 = vv.unsupported {what = "comparison over !vv.int and !vv.unknown"} : i1 from %0 : !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":21:24)
      vv.ensure %2 result %0 : !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":21:5)
      vv.yield
    } loc("tests/python/fixtures/unsafe/unsafe.verify.py":19:1)
    return loc("tests/python/fixtures/unsafe/unsafe.verify.py":21:5)
  } loc("tests/python/fixtures/unsafe/unsafe.verify.py":19:1)

  func.func @audited_spec(%arg0: !vv.int) attributes {vv.property = "calls the trusted helper"} {
    %0 = vv.call @audited(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":26:5)
    return loc("tests/python/fixtures/unsafe/unsafe.verify.py":26:5)
  } loc("tests/python/fixtures/unsafe/unsafe.verify.py":25:1)

  func.func @bounded_spec(%arg0: !vv.int) attributes {vv.property = "calls the bounded trusted helper"} {
    %0 = vv.call @bounded_helper(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/unsafe/unsafe.verify.py":31:5)
    return loc("tests/python/fixtures/unsafe/unsafe.verify.py":31:5)
  } loc("tests/python/fixtures/unsafe/unsafe.verify.py":30:1)

  func.func @normalized(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/unsafe/normalize.py":5:30)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/unsafe/normalize.py":5:30)
    %2 = scf.if %1 -> (!vv.int) {
      scf.yield %arg0 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":5:12)
    } else {
      %3 = vv.int.const 0 loc("tests/python/fixtures/unsafe/normalize.py":5:37)
      %4 = vv.sub %3, %arg0 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":5:37)
      scf.yield %4 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":5:12)
    } loc("tests/python/fixtures/unsafe/normalize.py":5:12)
    return %2 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":5:5)
  } loc("tests/python/fixtures/unsafe/normalize.py":4:1)

  func.func @legacy(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/unsafe/normalize.py":9:13)
    %1 = vv.int.const 0 loc("tests/python/fixtures/unsafe/normalize.py":10:18)
    %2 = vv.range %1, %arg0 : !vv.int, !vv.int -> !vv.seq<!vv.int> loc("tests/python/fixtures/unsafe/normalize.py":10:18)
    %3 = vv.fold %2, %0 {binder = "entry"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
      ^bb0(%4: !vv.int, %5: !vv.int):
        %6 = vv.add %5, %4 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":11:17)
        vv.yield %6 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":10:5)
    } loc("tests/python/fixtures/unsafe/normalize.py":10:5)
    return %3 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":12:5)
  } loc("tests/python/fixtures/unsafe/normalize.py":8:1)

  func.func @audited(%arg0: !vv.int) -> !vv.int attributes {vv.target = "unsafe_proved"} {
    vv.trust_scope attributes {contract = "require value >= 0; ensure result >= 0", reason = "reviewed with the platform team", audit_status = "pending"} {
      %0 = vv.int.const 0 loc("tests/python/fixtures/unsafe/normalize.py":21:10)
      %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/unsafe/normalize.py":21:10)
      vv.require %1 loc("tests/python/fixtures/unsafe/normalize.py":21:1)
      vv.ensure %1 result %arg0 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":24:5)
      vv.guard %1 {kind = "exit", failure = "raise"} loc("tests/python/fixtures/unsafe/normalize.py":24:5)
      vv.yield
    } loc("tests/python/fixtures/unsafe/normalize.py":16:1)
    return %arg0 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":26:5)
  } loc("tests/python/fixtures/unsafe/normalize.py":15:1)

  func.func @bounded_helper(%arg0: !vv.int) -> !vv.int attributes {vv.target = "unsafe_bounded_proved"} {
    vv.trust_scope attributes {contract = "ensure result >= 0", reason = "only checked on the documented small domain", audit_status = "pending"} {
      %0 = vv.int.const 0 loc("tests/python/fixtures/unsafe/normalize.py":35:11)
      %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/unsafe/normalize.py":35:11)
      vv.ensure %1 result %arg0 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":35:1)
      vv.yield
    } loc("tests/python/fixtures/unsafe/normalize.py":30:1)
    return %arg0 : !vv.int loc("tests/python/fixtures/unsafe/normalize.py":37:5)
  } loc("tests/python/fixtures/unsafe/normalize.py":29:1)
}
