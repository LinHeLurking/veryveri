module {
  func.func @two_spec(%arg0: !vv.int) attributes {vv.property = "two observations of the same result"} {
    %0 = vv.call @inc(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":7:14)
    %1 = vv.int.const 1 loc("tests/python/fixtures/ensures/ensures.verify.py":8:32)
    %2 = vv.add %arg0, %1 : !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":8:24)
    %3 = vv.cmp %0, %2 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":8:24)
    vv.ensure %3 result %0 : !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":8:5)
    %4 = vv.cmp %0, %arg0 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":9:23)
    vv.ensure %4 result %0 : !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":9:5)
    %5 = vv.cmp %0, %arg0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":9:50)
    vv.ensure %5 result %0 : !vv.int loc("tests/python/fixtures/ensures/ensures.verify.py":9:31)
    return loc("tests/python/fixtures/ensures/ensures.verify.py":9:31)
  } loc("tests/python/fixtures/ensures/ensures.verify.py":6:1)

  func.func @inc(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 1 loc("tests/python/fixtures/ensures/increments.py":2:20)
    %1 = vv.add %arg0, %0 : !vv.int loc("tests/python/fixtures/ensures/increments.py":2:12)
    return %1 : !vv.int loc("tests/python/fixtures/ensures/increments.py":2:5)
  } loc("tests/python/fixtures/ensures/increments.py":1:1)
}
