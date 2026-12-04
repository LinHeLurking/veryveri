module {
  func.func @exit_write_spec(%arg0: !vv.seq<!vv.int>, %arg1: !vv.int) attributes {vv.property = "a search loop with an exit write lowers to vv.any"} {
    %0 = vv.call @exit_with_write(%arg0, %arg1) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("tests/python/fixtures/loops/loops.verify.py":7:14)
    %1 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.verify.py":7:44)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.verify.py":7:44)
    vv.ensure %2 loc("tests/python/fixtures/loops/loops.verify.py":7:5)
    return loc("tests/python/fixtures/loops/loops.verify.py":7:5)
  } loc("tests/python/fixtures/loops/loops.verify.py":6:1)

  func.func @generator_spec(%arg0: !vv.seq<!vv.int>) attributes {vv.property = "the generator form lowers to vv.any"} {
    %0 = vv.call @has_negative(%arg0) : (!vv.seq<!vv.int>) -> i1 loc("tests/python/fixtures/loops/loops.verify.py":12:14)
    %1 = vv.any %arg0 {binder = "x"} : !vv.seq<!vv.int> {
      ^bb0(%2: !vv.int):
        %3 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.verify.py":12:42)
        %4 = vv.cmp %2, %3 {predicate = "slt"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.verify.py":12:42)
        vv.yield %4 : i1 loc("tests/python/fixtures/loops/loops.verify.py":12:34)
    } loc("tests/python/fixtures/loops/loops.verify.py":12:34)
    %5 = vv.cmp %0, %1 {predicate = "eq"} : i1, i1 loc("tests/python/fixtures/loops/loops.verify.py":12:34)
    vv.ensure %5 loc("tests/python/fixtures/loops/loops.verify.py":12:5)
    return loc("tests/python/fixtures/loops/loops.verify.py":12:5)
  } loc("tests/python/fixtures/loops/loops.verify.py":11:1)

  func.func @continuing_write_spec(%arg0: !vv.seq<!vv.int>) attributes {vv.property = "a loop whose continuing path writes is a gap"} {
    %0 = vv.call @continuing_write(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/loops/loops.verify.py":17:14)
    %1 = vv.int.const -1 loc("tests/python/fixtures/loops/loops.verify.py":17:38)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.verify.py":17:38)
    vv.ensure %2 loc("tests/python/fixtures/loops/loops.verify.py":17:5)
    return loc("tests/python/fixtures/loops/loops.verify.py":17:5)
  } loc("tests/python/fixtures/loops/loops.verify.py":16:1)

  func.func @else_spec(%arg0: !vv.seq<!vv.int>) attributes {vv.property = "a for/else loop is a gap"} {
    %0 = vv.call @with_else(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/loops/loops.verify.py":22:14)
    %1 = vv.int.const -1 loc("tests/python/fixtures/loops/loops.verify.py":22:31)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.verify.py":22:31)
    vv.ensure %2 loc("tests/python/fixtures/loops/loops.verify.py":22:5)
    return loc("tests/python/fixtures/loops/loops.verify.py":22:5)
  } loc("tests/python/fixtures/loops/loops.verify.py":21:1)

  func.func @binder_spec(%arg0: !vv.seq<!vv.int>) attributes {vv.property = "an exit that reads the loop variable is a gap"} {
    %0 = vv.call @exit_reads_binder(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/loops/loops.verify.py":27:14)
    %1 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.verify.py":27:39)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.verify.py":27:39)
    vv.ensure %2 loc("tests/python/fixtures/loops/loops.verify.py":27:5)
    return loc("tests/python/fixtures/loops/loops.verify.py":27:5)
  } loc("tests/python/fixtures/loops/loops.verify.py":26:1)

  func.func @exit_with_write(%arg0: !vv.seq<!vv.int>, %arg1: !vv.int) -> !vv.int {
    %0 = vv.any %arg0 {binder = "x"} : !vv.seq<!vv.int> {
      ^bb0(%1: !vv.int):
        %2 = vv.cmp %1, %arg1 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.py":26:16)
        vv.yield %2 : i1 loc("tests/python/fixtures/loops/loops.py":25:5)
    } loc("tests/python/fixtures/loops/loops.py":25:5)
    %3 = scf.if %0 -> (!vv.int) {
      %4 = vv.int.const 7 loc("tests/python/fixtures/loops/loops.py":27:20)
      scf.yield %4 : !vv.int loc("tests/python/fixtures/loops/loops.py":25:5)
    } else {
      %5 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.py":29:12)
      scf.yield %5 : !vv.int loc("tests/python/fixtures/loops/loops.py":25:5)
    } loc("tests/python/fixtures/loops/loops.py":25:5)
    return %3 : !vv.int loc("tests/python/fixtures/loops/loops.py":29:5)
  } loc("tests/python/fixtures/loops/loops.py":24:1)

  func.func @has_negative(%arg0: !vv.seq<!vv.int>) -> i1 {
    %0 = vv.any %arg0 {binder = "x"} : !vv.seq<!vv.int> {
      ^bb0(%1: !vv.int):
        %2 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.py":58:20)
        %3 = vv.cmp %1, %2 {predicate = "slt"} : !vv.int, !vv.int loc("tests/python/fixtures/loops/loops.py":58:20)
        vv.yield %3 : i1 loc("tests/python/fixtures/loops/loops.py":58:12)
    } loc("tests/python/fixtures/loops/loops.py":58:12)
    return %0 : i1 loc("tests/python/fixtures/loops/loops.py":58:5)
  } loc("tests/python/fixtures/loops/loops.py":57:1)

  func.func @continuing_write(%arg0: !vv.seq<!vv.int>) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.py":33:12)
    %1 = vv.unsupported {what = "for statement is not a fold or a search: the continuing path writes 'seen'"} : !vv.int loc("tests/python/fixtures/loops/loops.py":35:9)
    %2 = vv.unsupported {what = "for statement is not a fold or a search: the continuing path writes 'seen'"} : !vv.int loc("tests/python/fixtures/loops/loops.py":38:5)
    return %2 : !vv.int loc("tests/python/fixtures/loops/loops.py":38:5)
  } loc("tests/python/fixtures/loops/loops.py":32:1)

  func.func @with_else(%arg0: !vv.seq<!vv.int>) -> !vv.int {
    %0 = vv.unsupported {what = "for statement is not a fold or a search: a for/else clause"} : !vv.unknown loc("tests/python/fixtures/loops/loops.py":46:9)
    %1 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.py":47:12)
    %2 = vv.unsupported {what = "for statement is not a fold or a search: a for/else clause"} : !vv.int loc("tests/python/fixtures/loops/loops.py":47:5)
    return %2 : !vv.int loc("tests/python/fixtures/loops/loops.py":47:5)
  } loc("tests/python/fixtures/loops/loops.py":41:1)

  func.func @exit_reads_binder(%arg0: !vv.seq<!vv.int>) -> !vv.int {
    %0 = vv.unsupported {what = "for statement is not a fold or a search: the exit path reads the loop variable 'x', which a search does not expose"} : !vv.unknown loc("tests/python/fixtures/loops/loops.py":53:20)
    %1 = vv.int.const 0 loc("tests/python/fixtures/loops/loops.py":54:12)
    %2 = vv.unsupported {what = "for statement is not a fold or a search: the exit path reads the loop variable 'x', which a search does not expose"} : !vv.int loc("tests/python/fixtures/loops/loops.py":54:5)
    return %2 : !vv.int loc("tests/python/fixtures/loops/loops.py":54:5)
  } loc("tests/python/fixtures/loops/loops.py":50:1)
}
