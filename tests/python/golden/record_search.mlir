module {
  func.func @gate_spec(%arg0: !vv.record<scopes: !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>>, strict: i1>) attributes {vv.property = "no scopes means no violation"} {
    %0 = vv.field %arg0 {field = "scopes"} : !vv.record<scopes: !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>>, strict: i1> -> !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>> loc("tests/python/fixtures/loops/record_search.verify.py":7:19)
    %1 = vv.len %0 : !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>> loc("tests/python/fixtures/loops/record_search.verify.py":7:15)
    %2 = vv.int.const 0 loc("tests/python/fixtures/loops/record_search.verify.py":7:32)
    %3 = vv.cmp %1, %2 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/record_search.verify.py":7:32)
    vv.require %3 loc("tests/python/fixtures/loops/record_search.verify.py":7:5)
    %4 = vv.call @violation_code(%arg0) : (!vv.record<scopes: !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>>, strict: i1>) -> !vv.int loc("tests/python/fixtures/loops/record_search.verify.py":8:14)
    %5 = vv.int.const 0 loc("tests/python/fixtures/loops/record_search.verify.py":8:35)
    %6 = vv.cmp %4, %5 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/record_search.verify.py":8:35)
    vv.ensure %6 loc("tests/python/fixtures/loops/record_search.verify.py":8:5)
    return loc("tests/python/fixtures/loops/record_search.verify.py":8:5)
  } loc("tests/python/fixtures/loops/record_search.verify.py":6:1)

  func.func @violation_code(%arg0: !vv.record<scopes: !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>>, strict: i1>) -> !vv.int {
    %0 = vv.field %arg0 {field = "scopes"} : !vv.record<scopes: !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>>, strict: i1> -> !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>> loc("tests/python/fixtures/loops/loops.py":18:14)
    %1 = vv.any %0 {binder = "s"} : !vv.seq<!vv.record<status: !vv.string, digest: !vv.string>> {
      ^bb0(%2: !vv.record<status: !vv.string, digest: !vv.string>):
        %3 = vv.field %2 {field = "status"} : !vv.record<status: !vv.string, digest: !vv.string> -> !vv.string loc("tests/python/fixtures/loops/loops.py":19:12)
        %4 = vv.string.const "approved" loc("tests/python/fixtures/loops/loops.py":19:24)
        %5 = vv.cmp %3, %4 {predicate = "ne"} : !vv.string, !vv.string loc("tests/python/fixtures/loops/loops.py":19:24)
        %6 = scf.if %5 -> (i1) {
          %7 = arith.constant true loc("tests/python/fixtures/loops/loops.py":19:12)
          scf.yield %7 : i1 loc("tests/python/fixtures/loops/loops.py":19:12)
        } else {
          %8 = vv.field %2 {field = "digest"} : !vv.record<status: !vv.string, digest: !vv.string> -> !vv.string loc("tests/python/fixtures/loops/loops.py":19:38)
          %9 = vv.string.const "" loc("tests/python/fixtures/loops/loops.py":19:50)
          %10 = vv.cmp %8, %9 {predicate = "eq"} : !vv.string, !vv.string loc("tests/python/fixtures/loops/loops.py":19:50)
          scf.yield %10 : i1 loc("tests/python/fixtures/loops/loops.py":19:12)
        } loc("tests/python/fixtures/loops/loops.py":19:12)
        vv.yield %6 : i1 loc("tests/python/fixtures/loops/loops.py":18:5)
    } loc("tests/python/fixtures/loops/loops.py":18:5)
    %11 = scf.if %1 -> (!vv.int) {
      %12 = vv.int.const 3 loc("tests/python/fixtures/loops/loops.py":20:20)
      scf.yield %12 : !vv.int loc("tests/python/fixtures/loops/loops.py":18:5)
    } else {
      %13 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.py":21:12)
      scf.yield %13 : !vv.int loc("tests/python/fixtures/loops/loops.py":18:5)
    } loc("tests/python/fixtures/loops/loops.py":18:5)
    return %11 : !vv.int loc("tests/python/fixtures/loops/loops.py":21:5)
  } loc("tests/python/fixtures/loops/loops.py":17:1)
}
