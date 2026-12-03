module {
  func.func @classify_spec(%arg0: !vv.int) attributes {vv.property = "classify is sign-correct on each branch"} {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":9:20)
    %1 = vv.cmp %arg0, %0 {predicate = "ne"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":9:20)
    vv.require %1 loc("tests/python/fixtures/branches/branches.verify.py":9:5)
    %2 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":10:12)
    %3 = vv.cmp %arg0, %2 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":10:12)
    scf.if %3 {
      %4 = vv.call @classify(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":11:18)
      %5 = vv.int.const 1 loc("tests/python/fixtures/branches/branches.verify.py":11:33)
      %6 = vv.cmp %4, %5 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":11:33)
      vv.ensure %6 loc("tests/python/fixtures/branches/branches.verify.py":11:9)
      scf.yield
    } else {
      %7 = vv.call @classify(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":13:18)
      %8 = vv.int.const -1 loc("tests/python/fixtures/branches/branches.verify.py":13:33)
      %9 = vv.cmp %7, %8 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":13:33)
      vv.ensure %9 loc("tests/python/fixtures/branches/branches.verify.py":13:9)
      scf.yield
    } loc("tests/python/fixtures/branches/branches.verify.py":10:5)
    return loc("tests/python/fixtures/branches/branches.verify.py":10:5)
  } loc("tests/python/fixtures/branches/branches.verify.py":8:1)

  func.func @swapped_spec(%arg0: !vv.int) attributes {vv.property = "swapped classify fails with a witness"} {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":18:20)
    %1 = vv.cmp %arg0, %0 {predicate = "ne"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":18:20)
    vv.require %1 loc("tests/python/fixtures/branches/branches.verify.py":18:5)
    %2 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":19:12)
    %3 = vv.cmp %arg0, %2 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":19:12)
    scf.if %3 {
      %4 = vv.call @classify_wrong(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":20:18)
      %5 = vv.int.const 1 loc("tests/python/fixtures/branches/branches.verify.py":20:39)
      %6 = vv.cmp %4, %5 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":20:39)
      vv.ensure %6 loc("tests/python/fixtures/branches/branches.verify.py":20:9)
      scf.yield
    } else {
      %7 = vv.call @classify_wrong(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":22:18)
      %8 = vv.int.const -1 loc("tests/python/fixtures/branches/branches.verify.py":22:39)
      %9 = vv.cmp %7, %8 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":22:39)
      vv.ensure %9 loc("tests/python/fixtures/branches/branches.verify.py":22:9)
      scf.yield
    } loc("tests/python/fixtures/branches/branches.verify.py":19:5)
    return loc("tests/python/fixtures/branches/branches.verify.py":19:5)
  } loc("tests/python/fixtures/branches/branches.verify.py":17:1)

  func.func @partial_spec(%arg0: !vv.int) attributes {vv.property = "only the modelled branch is proved"} {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":27:20)
    %1 = vv.cmp %arg0, %0 {predicate = "ne"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":27:20)
    vv.require %1 loc("tests/python/fixtures/branches/branches.verify.py":27:5)
    %2 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":28:12)
    %3 = vv.cmp %arg0, %2 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":28:12)
    scf.if %3 {
      %4 = vv.call @classify(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":29:18)
      %5 = vv.int.const 1 loc("tests/python/fixtures/branches/branches.verify.py":29:33)
      %6 = vv.cmp %4, %5 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":29:33)
      vv.ensure %6 loc("tests/python/fixtures/branches/branches.verify.py":29:9)
      scf.yield
    } else {
      %7 = vv.opaque_call "floor"(%arg0) : (!vv.int) -> !vv.unknown loc("tests/python/fixtures/branches/branches.verify.py":31:18)
      %8 = vv.int.const -1 loc("tests/python/fixtures/branches/branches.verify.py":31:30)
      %9 = vv.unsupported {what = "comparison over !vv.unknown and !vv.int"} : i1 from %7 : !vv.unknown loc("tests/python/fixtures/branches/branches.verify.py":31:30)
      vv.ensure %9 loc("tests/python/fixtures/branches/branches.verify.py":31:9)
      scf.yield
    } loc("tests/python/fixtures/branches/branches.verify.py":28:5)
    return loc("tests/python/fixtures/branches/branches.verify.py":28:5)
  } loc("tests/python/fixtures/branches/branches.verify.py":26:1)

  func.func @leak_spec(%arg0: !vv.int) attributes {vv.property = "branch-assigned names do not leak"} {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":36:12)
    %1 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":36:12)
    scf.if %1 {
      %2 = vv.int.const 1 loc("tests/python/fixtures/branches/branches.verify.py":37:17)
      scf.yield
    } else {
      %3 = vv.int.const -1 loc("tests/python/fixtures/branches/branches.verify.py":39:17)
      scf.yield
    } loc("tests/python/fixtures/branches/branches.verify.py":36:5)
    %4 = vv.unsupported {what = "unbound name 'value'"} : !vv.unknown loc("tests/python/fixtures/branches/branches.verify.py":40:14)
    %5 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":40:23)
    %6 = vv.unsupported {what = "comparison over !vv.unknown and !vv.int"} : i1 from %4 : !vv.unknown loc("tests/python/fixtures/branches/branches.verify.py":40:23)
    vv.ensure %6 loc("tests/python/fixtures/branches/branches.verify.py":40:5)
    return loc("tests/python/fixtures/branches/branches.verify.py":40:5)
  } loc("tests/python/fixtures/branches/branches.verify.py":35:1)

  func.func @elif_spec(%arg0: !vv.int) attributes {vv.property = "elif branches each get their own clause"} {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":45:12)
    %1 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":45:12)
    scf.if %1 {
      %2 = vv.call @classify(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":46:18)
      %3 = vv.int.const 1 loc("tests/python/fixtures/branches/branches.verify.py":46:33)
      %4 = vv.cmp %2, %3 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":46:33)
      vv.ensure %4 loc("tests/python/fixtures/branches/branches.verify.py":46:9)
      scf.yield
    } else {
      %5 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":47:14)
      %6 = vv.cmp %arg0, %5 {predicate = "slt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":47:14)
      scf.if %6 {
        %7 = vv.call @classify(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":48:18)
        %8 = vv.int.const -1 loc("tests/python/fixtures/branches/branches.verify.py":48:33)
        %9 = vv.cmp %7, %8 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":48:33)
        vv.ensure %9 loc("tests/python/fixtures/branches/branches.verify.py":48:9)
        scf.yield
      } else {
        %10 = vv.call @classify_zero(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":50:18)
        %11 = vv.int.const 1 loc("tests/python/fixtures/branches/branches.verify.py":50:38)
        %12 = vv.cmp %10, %11 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":50:38)
        vv.ensure %12 loc("tests/python/fixtures/branches/branches.verify.py":50:9)
        scf.yield
      } loc("tests/python/fixtures/branches/branches.verify.py":47:5)
      scf.yield
    } loc("tests/python/fixtures/branches/branches.verify.py":45:5)
    return loc("tests/python/fixtures/branches/branches.verify.py":45:5)
  } loc("tests/python/fixtures/branches/branches.verify.py":44:1)

  func.func @dispatch_spec(%arg0: !vv.int) attributes {vv.property = "production branches contain their calls"} {
    %0 = vv.call @dispatch(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/branches.verify.py":55:14)
    %1 = vv.int.const 0 loc("tests/python/fixtures/branches/branches.verify.py":56:24)
    %2 = vv.cmp %0, %1 {predicate = "eq"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/branches.verify.py":56:24)
    vv.ensure %2 result %0 : !vv.int loc("tests/python/fixtures/branches/branches.verify.py":56:5)
    return loc("tests/python/fixtures/branches/branches.verify.py":56:5)
  } loc("tests/python/fixtures/branches/branches.verify.py":54:1)

  func.func @classify(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/sign.py":5:21)
    %1 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/sign.py":5:21)
    %2 = scf.if %1 -> (!vv.int) {
      %3 = vv.int.const 1 loc("tests/python/fixtures/branches/sign.py":5:12)
      scf.yield %3 : !vv.int loc("tests/python/fixtures/branches/sign.py":5:12)
    } else {
      %4 = vv.int.const -1 loc("tests/python/fixtures/branches/sign.py":5:28)
      scf.yield %4 : !vv.int loc("tests/python/fixtures/branches/sign.py":5:12)
    } loc("tests/python/fixtures/branches/sign.py":5:12)
    return %2 : !vv.int loc("tests/python/fixtures/branches/sign.py":5:5)
  } loc("tests/python/fixtures/branches/sign.py":4:1)

  func.func @classify_wrong(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/sign.py":10:22)
    %1 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/sign.py":10:22)
    %2 = scf.if %1 -> (!vv.int) {
      %3 = vv.int.const -1 loc("tests/python/fixtures/branches/sign.py":10:12)
      scf.yield %3 : !vv.int loc("tests/python/fixtures/branches/sign.py":10:12)
    } else {
      %4 = vv.int.const 1 loc("tests/python/fixtures/branches/sign.py":10:29)
      scf.yield %4 : !vv.int loc("tests/python/fixtures/branches/sign.py":10:12)
    } loc("tests/python/fixtures/branches/sign.py":10:12)
    return %2 : !vv.int loc("tests/python/fixtures/branches/sign.py":10:5)
  } loc("tests/python/fixtures/branches/sign.py":8:1)

  func.func @classify_zero(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/sign.py":15:22)
    %1 = vv.cmp %arg0, %0 {predicate = "sge"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/sign.py":15:22)
    %2 = scf.if %1 -> (!vv.int) {
      %3 = vv.int.const 1 loc("tests/python/fixtures/branches/sign.py":15:12)
      scf.yield %3 : !vv.int loc("tests/python/fixtures/branches/sign.py":15:12)
    } else {
      %4 = vv.int.const -1 loc("tests/python/fixtures/branches/sign.py":15:29)
      scf.yield %4 : !vv.int loc("tests/python/fixtures/branches/sign.py":15:12)
    } loc("tests/python/fixtures/branches/sign.py":15:12)
    return %2 : !vv.int loc("tests/python/fixtures/branches/sign.py":15:5)
  } loc("tests/python/fixtures/branches/sign.py":13:1)

  func.func @dispatch(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 0 loc("tests/python/fixtures/branches/sign.py":27:12)
    %1 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("tests/python/fixtures/branches/sign.py":27:12)
    scf.if %1 {
      %2 = vv.call @positive_step(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/sign.py":28:9)
      scf.yield
    } else {
      %3 = vv.call @negative_step(%arg0) : (!vv.int) -> !vv.int loc("tests/python/fixtures/branches/sign.py":30:9)
      scf.yield
    } loc("tests/python/fixtures/branches/sign.py":27:5)
    %4 = vv.int.const 0 loc("tests/python/fixtures/branches/sign.py":31:12)
    return %4 : !vv.int loc("tests/python/fixtures/branches/sign.py":31:5)
  } loc("tests/python/fixtures/branches/sign.py":26:1)

  func.func @positive_step(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 1 loc("tests/python/fixtures/branches/sign.py":19:16)
    %1 = vv.add %arg0, %0 : !vv.int loc("tests/python/fixtures/branches/sign.py":19:12)
    return %1 : !vv.int loc("tests/python/fixtures/branches/sign.py":19:5)
  } loc("tests/python/fixtures/branches/sign.py":18:1)

  func.func @negative_step(%arg0: !vv.int) -> !vv.int {
    %0 = vv.int.const 1 loc("tests/python/fixtures/branches/sign.py":23:16)
    %1 = vv.sub %arg0, %0 : !vv.int loc("tests/python/fixtures/branches/sign.py":23:12)
    return %1 : !vv.int loc("tests/python/fixtures/branches/sign.py":23:5)
  } loc("tests/python/fixtures/branches/sign.py":22:1)
}
