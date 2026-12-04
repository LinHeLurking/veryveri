module {
  func.func @counterexample_wins(%arg0: !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1>) attributes {vv.property = "a counterexample is always a violation"} {
    %0 = vv.field %arg0 {field = "counterexample"} : !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1> -> i1 loc("tests/python/fixtures/records/records.verify.py":7:15)
    vv.require %0 loc("tests/python/fixtures/records/records.verify.py":7:5)
    %1 = vv.call @gate(%arg0) : (!vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1>) -> !vv.int loc("tests/python/fixtures/records/records.verify.py":8:14)
    %2 = vv.int.const 3 loc("tests/python/fixtures/records/records.verify.py":8:25)
    %3 = vv.cmp %1, %2 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/records/records.verify.py":8:25)
    vv.ensure %3 loc("tests/python/fixtures/records/records.verify.py":8:5)
    return loc("tests/python/fixtures/records/records.verify.py":8:5)
  } loc("tests/python/fixtures/records/records.verify.py":6:1)

  func.func @tool_error_spec(%arg0: !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1>) attributes {vv.property = "a tool error is reported as its own outcome"} {
    %0 = vv.field %arg0 {field = "tool_error"} : !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1> -> i1 loc("tests/python/fixtures/records/records.verify.py":13:15)
    vv.require %0 loc("tests/python/fixtures/records/records.verify.py":13:5)
    %1 = vv.field %arg0 {field = "counterexample"} : !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1> -> i1 loc("tests/python/fixtures/records/records.verify.py":14:15)
    %2 = arith.constant false loc("tests/python/fixtures/records/records.verify.py":14:35)
    %3 = vv.cmp %1, %2 {predicate = "eq"} : i1, i1 loc("tests/python/fixtures/records/records.verify.py":14:35)
    vv.require %3 loc("tests/python/fixtures/records/records.verify.py":14:5)
    %4 = vv.call @gate(%arg0) : (!vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1>) -> !vv.int loc("tests/python/fixtures/records/records.verify.py":15:14)
    %5 = vv.int.const 2 loc("tests/python/fixtures/records/records.verify.py":15:25)
    %6 = vv.cmp %4, %5 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/records/records.verify.py":15:25)
    vv.ensure %6 loc("tests/python/fixtures/records/records.verify.py":15:5)
    return loc("tests/python/fixtures/records/records.verify.py":15:5)
  } loc("tests/python/fixtures/records/records.verify.py":12:1)

  func.func @defaults_spec() attributes {vv.property = "a call that relies on field defaults is a gap"} {
    %0 = vv.unsupported {what = "incomplete construction of GateInput"} : !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1> loc("tests/python/fixtures/records/records.verify.py":20:19)
    %1 = vv.call @gate(%0) : (!vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1>) -> !vv.int loc("tests/python/fixtures/records/records.verify.py":20:14)
    %2 = vv.int.const 0 loc("tests/python/fixtures/records/records.verify.py":20:35)
    %3 = vv.cmp %1, %2 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/records/records.verify.py":20:35)
    vv.ensure %3 loc("tests/python/fixtures/records/records.verify.py":20:5)
    return loc("tests/python/fixtures/records/records.verify.py":20:5)
  } loc("tests/python/fixtures/records/records.verify.py":19:1)

  func.func @gate(%arg0: !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1>) -> !vv.int {
    %0 = vv.field %arg0 {field = "counterexample"} : !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1> -> i1 loc("tests/python/fixtures/records/gate_model.py":16:8)
    %1 = scf.if %0 -> (!vv.int) {
      %2 = vv.int.const 3 loc("tests/python/fixtures/records/gate_model.py":17:16)
      scf.yield %2 : !vv.int loc("tests/python/fixtures/records/gate_model.py":16:5)
    } else {
      %3 = vv.field %arg0 {field = "tool_error"} : !vv.record<target: !vv.int, own: !vv.int, max_downgrade: !vv.int, counterexample: i1, tool_error: i1> -> i1 loc("tests/python/fixtures/records/gate_model.py":18:8)
      %4 = scf.if %3 -> (!vv.int) {
        %5 = vv.int.const 2 loc("tests/python/fixtures/records/gate_model.py":19:16)
        scf.yield %5 : !vv.int loc("tests/python/fixtures/records/gate_model.py":18:5)
      } else {
        %6 = vv.int.const 0 loc("tests/python/fixtures/records/gate_model.py":20:12)
        scf.yield %6 : !vv.int loc("tests/python/fixtures/records/gate_model.py":18:5)
      } loc("tests/python/fixtures/records/gate_model.py":18:5)
      scf.yield %4 : !vv.int loc("tests/python/fixtures/records/gate_model.py":16:5)
    } loc("tests/python/fixtures/records/gate_model.py":16:5)
    return %1 : !vv.int loc("tests/python/fixtures/records/gate_model.py":20:5)
  } loc("tests/python/fixtures/records/gate_model.py":15:1)
}
