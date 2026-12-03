module {
  func.func @increment_spec(%arg0: !vv.int) attributes {vv.property = "increment increases a nonnegative integer"} {
    %0 = vv.int.const 0 loc("examples/properties/python/scalar.verify.py":7:24)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("examples/properties/python/scalar.verify.py":7:24)
    vv.require %1 loc("examples/properties/python/scalar.verify.py":7:5)
    %2 = vv.snapshot %arg0 : !vv.int loc("examples/properties/python/scalar.verify.py":8:14)
    %3 = vv.old %2 : !vv.snapshot<!vv.int> loc("examples/properties/python/scalar.verify.py":8:14)
    %4 = vv.call @inc(%arg0) : (!vv.int) -> !vv.int loc("examples/properties/python/scalar.verify.py":9:14)
    %5 = vv.int.const 1 loc("examples/properties/python/scalar.verify.py":10:33)
    %6 = vv.add %3, %5 : !vv.int loc("examples/properties/python/scalar.verify.py":10:24)
    %7 = vv.cmp %4, %6 {predicate = "eq"} : !vv.int, !vv.int loc("examples/properties/python/scalar.verify.py":10:24)
    vv.ensure %7 result %4 : !vv.int loc("examples/properties/python/scalar.verify.py":10:5)
    %8 = vv.int.const 0 loc("examples/properties/python/scalar.verify.py":11:23)
    %9 = vv.cmp %4, %8 {predicate = "sgt"} : !vv.int, !vv.int loc("examples/properties/python/scalar.verify.py":11:23)
    vv.ensure %9 result %4 : !vv.int loc("examples/properties/python/scalar.verify.py":11:5)
    return loc("examples/properties/python/scalar.verify.py":11:5)
  } loc("examples/properties/python/scalar.verify.py":6:1)

  func.func @inc(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 1 loc("examples/properties/python/batch.py":23:20)
    %1 = vv.add %arg0, %0 : !vv.int loc("examples/properties/python/batch.py":23:12)
    return %1 : !vv.int loc("examples/properties/python/batch.py":23:5)
  } loc("examples/properties/python/batch.py":22:1)
}
