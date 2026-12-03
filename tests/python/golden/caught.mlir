module {
  func.func @clamp_spec(%arg0: !vv.int) attributes {vv.property = "the caught guard is a path of its own"} {
    %0 = vv.call @clamp_positive(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/caught/caught.verify.py":9:5)
    return loc("tests/python/fixtures/caught/caught.verify.py":9:5)
  } loc("tests/python/fixtures/caught/caught.verify.py":6:1)

  func.func @clamp_positive(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/caught/clamp.py":11:21)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/caught/clamp.py":11:21)
    %2 = scf.if %1 -> (!vv.int) {
      vv.guard %1 {kind = "entry", failure = "raise"} loc("tests/python/fixtures/caught/clamp.py":11:9)
      %3 = vv.int.const 0 loc("tests/python/fixtures/caught/clamp.py":8:11)
      %4 = vv.cmp %arg0, %3 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/caught/clamp.py":8:11)
      vv.ensure %4 result %arg0 : !vv.int loc("tests/python/fixtures/caught/clamp.py":10:5)
      scf.yield %arg0 : !vv.int loc("tests/python/fixtures/caught/clamp.py":10:5)
    } else {
      %5 = vv.int.const -1 loc("tests/python/fixtures/caught/clamp.py":14:16)
      %6 = vv.int.const 0 loc("tests/python/fixtures/caught/clamp.py":8:11)
      %7 = vv.cmp %5, %6 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/caught/clamp.py":8:11)
      vv.ensure %7 result %5 : !vv.int loc("tests/python/fixtures/caught/clamp.py":14:9)
      scf.yield %5 : !vv.int loc("tests/python/fixtures/caught/clamp.py":14:9)
    } loc("tests/python/fixtures/caught/clamp.py":10:5)
    return %2 : !vv.int loc("tests/python/fixtures/caught/clamp.py":15:5)
  } loc("tests/python/fixtures/caught/clamp.py":4:1)
}
