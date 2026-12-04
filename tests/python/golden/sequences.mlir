module {
  func.func @seq_specs(%arg0: !vv.seq<!vv.int>, %arg1: !vv.int, %arg2: !vv.int, %arg3: !vv.int, %arg4: !vv.int, %arg5: !vv.string) attributes {vv.property = "sequence fixtures lower to sequence ops"} {
    %0 = vv.call @weakest(%arg0, %arg1) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":19:14)
    %1 = vv.cmp %0, %arg1 {predicate = "sle"} : !vv.int, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":19:38)
    vv.ensure %1 loc("tests/python/fixtures/sequences/sequences.verify.py":19:5)
    %2 = vv.call @total(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":20:5)
    %3 = vv.call @sum_range(%arg2) : (!vv.int) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":21:5)
    %4 = vv.call @literals(%arg3, %arg4) : (!vv.int, !vv.int) -> !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/sequences.verify.py":22:5)
    %5 = vv.call @empty_literal() : () -> !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/sequences.verify.py":23:5)
    %6 = vv.call @local_append(%arg3, %arg4) : (!vv.int, !vv.int) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":24:5)
    %7 = vv.call @append_param(%arg0, %arg3) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":25:5)
    %8 = vv.call @early_exit(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":26:5)
    %9 = vv.call @two_carried(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":27:5)
    %10 = vv.call @untyped_empty() : () -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":28:5)
    %11 = vv.call @mixed(%arg3, %arg5) : (!vv.int, !vv.string) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":29:5)
    return loc("tests/python/fixtures/sequences/sequences.verify.py":29:5)
  } loc("tests/python/fixtures/sequences/sequences.verify.py":18:1)

  func.func @literal_fold_spec() attributes {vv.property = "a fold over a list literal reaches proved"} {
    %0 = vv.int.const 7 loc("tests/python/fixtures/sequences/sequences.verify.py":34:23)
    %1 = vv.int.const 2 loc("tests/python/fixtures/sequences/sequences.verify.py":34:26)
    %2 = vv.seq.empty : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/sequences.verify.py":34:22)
    %3 = vv.seq.append %2, %0 : !vv.seq<!vv.int>, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":34:23)
    %4 = vv.seq.append %3, %1 : !vv.seq<!vv.int>, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":34:26)
    %5 = vv.int.const 5 loc("tests/python/fixtures/sequences/sequences.verify.py":34:30)
    %6 = vv.call @weakest(%4, %5) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":34:14)
    %7 = vv.int.const 2 loc("tests/python/fixtures/sequences/sequences.verify.py":34:36)
    %8 = vv.cmp %6, %7 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":34:36)
    vv.ensure %8 loc("tests/python/fixtures/sequences/sequences.verify.py":34:5)
    return loc("tests/python/fixtures/sequences/sequences.verify.py":34:5)
  } loc("tests/python/fixtures/sequences/sequences.verify.py":33:1)

  func.func @append_param_spec(%arg0: !vv.seq<!vv.int>, %arg1: !vv.int) attributes {vv.property = "append to a parameter is an aliasing gap"} {
    %0 = vv.call @append_param(%arg0, %arg1) : (!vv.seq<!vv.int>, !vv.int) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":39:14)
    %1 = vv.int.const 0 loc("tests/python/fixtures/sequences/sequences.verify.py":39:37)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":39:37)
    vv.ensure %2 loc("tests/python/fixtures/sequences/sequences.verify.py":39:5)
    return loc("tests/python/fixtures/sequences/sequences.verify.py":39:5)
  } loc("tests/python/fixtures/sequences/sequences.verify.py":38:1)

  func.func @early_exit_spec(%arg0: !vv.seq<!vv.int>) attributes {vv.property = "an early return leaves the loop"} {
    %0 = vv.call @early_exit(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":44:14)
    %1 = vv.int.const -1 loc("tests/python/fixtures/sequences/sequences.verify.py":44:32)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":44:32)
    vv.ensure %2 loc("tests/python/fixtures/sequences/sequences.verify.py":44:5)
    return loc("tests/python/fixtures/sequences/sequences.verify.py":44:5)
  } loc("tests/python/fixtures/sequences/sequences.verify.py":43:1)

  func.func @two_carried_spec(%arg0: !vv.seq<!vv.int>) attributes {vv.property = "two carried variables are not a fold"} {
    %0 = vv.call @two_carried(%arg0) : (!vv.seq<!vv.int>) -> !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":49:14)
    %1 = vv.int.const 0 loc("tests/python/fixtures/sequences/sequences.verify.py":49:33)
    %2 = vv.cmp %0, %1 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/sequences/sequences.verify.py":49:33)
    vv.ensure %2 loc("tests/python/fixtures/sequences/sequences.verify.py":49:5)
    return loc("tests/python/fixtures/sequences/sequences.verify.py":49:5)
  } loc("tests/python/fixtures/sequences/sequences.verify.py":48:1)

  func.func @weakest(%arg0: !vv.seq<!vv.int>, %arg1: !vv.int) -> !vv.int {
    %0 = vv.fold %arg0, %arg1 {binder = "dependency"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
      ^bb0(%1: !vv.int, %2: !vv.int):
        %3 = vv.cmp %1, %2 {predicate = "slt"} : !vv.int, !vv.int loc("tests/python/fixtures/sequences/listops.py":7:25)
        %4 = scf.if %3 -> (!vv.int) {
          scf.yield %1 : !vv.int loc("tests/python/fixtures/sequences/listops.py":7:9)
        } else {
          scf.yield %2 : !vv.int loc("tests/python/fixtures/sequences/listops.py":7:9)
        } loc("tests/python/fixtures/sequences/listops.py":7:9)
        vv.yield %4 : !vv.int loc("tests/python/fixtures/sequences/listops.py":6:5)
    } loc("tests/python/fixtures/sequences/listops.py":6:5)
    return %0 : !vv.int loc("tests/python/fixtures/sequences/listops.py":9:5)
  } loc("tests/python/fixtures/sequences/listops.py":4:1)

  func.func @total(%arg0: !vv.seq<!vv.int>) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/sequences/listops.py":13:14)
    %1 = vv.fold %arg0, %0 {binder = "value"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
      ^bb0(%2: !vv.int, %3: !vv.int):
        %4 = vv.add %3, %2 : !vv.int loc("tests/python/fixtures/sequences/listops.py":15:9)
        vv.yield %4 : !vv.int loc("tests/python/fixtures/sequences/listops.py":14:5)
    } loc("tests/python/fixtures/sequences/listops.py":14:5)
    return %1 : !vv.int loc("tests/python/fixtures/sequences/listops.py":16:5)
  } loc("tests/python/fixtures/sequences/listops.py":12:1)

  func.func @sum_range(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/sequences/listops.py":20:11)
    %1 = vv.int.const 0 loc("tests/python/fixtures/sequences/listops.py":21:20)
    %2 = vv.range %1, %arg0 : !vv.int, !vv.int -> !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":21:14)
    %3 = vv.fold %2, %0 {binder = "i"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
      ^bb0(%4: !vv.int, %5: !vv.int):
        %6 = vv.add %5, %4 : !vv.int loc("tests/python/fixtures/sequences/listops.py":22:15)
        vv.yield %6 : !vv.int loc("tests/python/fixtures/sequences/listops.py":21:5)
    } loc("tests/python/fixtures/sequences/listops.py":21:5)
    return %3 : !vv.int loc("tests/python/fixtures/sequences/listops.py":23:5)
  } loc("tests/python/fixtures/sequences/listops.py":19:1)

  func.func @literals(%arg0: !vv.int, %arg1: !vv.int) -> !vv.seq<!vv.int> {
    %0 = vv.seq.empty : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":27:12)
    %1 = vv.seq.append %0, %arg0 : !vv.seq<!vv.int>, !vv.int loc("tests/python/fixtures/sequences/listops.py":27:13)
    %2 = vv.seq.append %1, %arg1 : !vv.seq<!vv.int>, !vv.int loc("tests/python/fixtures/sequences/listops.py":27:16)
    return %2 : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":28:5)
  } loc("tests/python/fixtures/sequences/listops.py":26:1)

  func.func @empty_literal() -> !vv.seq<!vv.int> {
    %0 = vv.seq.empty : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":32:12)
    return %0 : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":32:5)
  } loc("tests/python/fixtures/sequences/listops.py":31:1)

  func.func @local_append(%arg0: !vv.int, %arg1: !vv.int) -> !vv.int {
    %0 = vv.seq.empty : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":36:21)
    %1 = vv.seq.append %0, %arg0 : !vv.seq<!vv.int>, !vv.int loc("tests/python/fixtures/sequences/listops.py":37:5)
    %2 = vv.seq.append %1, %arg1 : !vv.seq<!vv.int>, !vv.int loc("tests/python/fixtures/sequences/listops.py":38:5)
    %3 = vv.len %2 : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":39:12)
    return %3 : !vv.int loc("tests/python/fixtures/sequences/listops.py":39:5)
  } loc("tests/python/fixtures/sequences/listops.py":35:1)

  func.func @append_param(%arg0: !vv.seq<!vv.int>, %arg1: !vv.int) -> !vv.int {
    %0 = vv.unsupported {what = "append to parameter 'xs': Python lists alias, so this mutates the caller's list, which a value-semantics sequence cannot express"} : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":43:5)
    %1 = vv.len %0 : !vv.seq<!vv.int> loc("tests/python/fixtures/sequences/listops.py":44:12)
    return %1 : !vv.int loc("tests/python/fixtures/sequences/listops.py":44:5)
  } loc("tests/python/fixtures/sequences/listops.py":42:1)

  func.func @early_exit(%arg0: !vv.seq<!vv.int>) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/sequences/listops.py":48:11)
    %1 = vv.unsupported {what = "for statement is not a fold or a search: the continuing path writes 'acc'"} : !vv.int loc("tests/python/fixtures/sequences/listops.py":52:9)
    %2 = vv.unsupported {what = "for statement is not a fold or a search: the continuing path writes 'acc'"} : !vv.int loc("tests/python/fixtures/sequences/listops.py":53:5)
    return %2 : !vv.int loc("tests/python/fixtures/sequences/listops.py":53:5)
  } loc("tests/python/fixtures/sequences/listops.py":47:1)

  func.func @two_carried(%arg0: !vv.seq<!vv.int>) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/sequences/listops.py":57:11)
    %1 = vv.int.const 0 loc("tests/python/fixtures/sequences/listops.py":58:13)
    %2 = vv.unsupported {what = "for statement is not a fold: the loop carries 2 variables (acc, count); a fold carries exactly one"} : !vv.int loc("tests/python/fixtures/sequences/listops.py":61:9)
    %3 = vv.unsupported {what = "for statement is not a fold: the loop carries 2 variables (acc, count); a fold carries exactly one"} : !vv.int loc("tests/python/fixtures/sequences/listops.py":61:9)
    %4 = vv.add %2, %3 : !vv.int loc("tests/python/fixtures/sequences/listops.py":62:12)
    return %4 : !vv.int loc("tests/python/fixtures/sequences/listops.py":62:5)
  } loc("tests/python/fixtures/sequences/listops.py":56:1)

  func.func @untyped_empty() -> !vv.int {
    %0 = vv.unsupported {what = "empty list literal: no element type can be derived (annotate the target or the parameter)"} : !vv.unknown loc("tests/python/fixtures/sequences/listops.py":66:10)
    %1 = vv.unsupported {what = "len of !vv.unknown"} : !vv.int from %0 : !vv.unknown loc("tests/python/fixtures/sequences/listops.py":67:12)
    return %1 : !vv.int loc("tests/python/fixtures/sequences/listops.py":67:5)
  } loc("tests/python/fixtures/sequences/listops.py":65:1)

  func.func @mixed(%arg0: !vv.int, %arg1: !vv.string) -> !vv.int {
    %0 = vv.unsupported {what = "heterogeneous list literal (!vv.int, !vv.string)"} : !vv.unknown loc("tests/python/fixtures/sequences/listops.py":71:10)
    %1 = vv.unsupported {what = "len of !vv.unknown"} : !vv.int from %0 : !vv.unknown loc("tests/python/fixtures/sequences/listops.py":72:12)
    return %1 : !vv.int loc("tests/python/fixtures/sequences/listops.py":72:5)
  } loc("tests/python/fixtures/sequences/listops.py":70:1)
}
