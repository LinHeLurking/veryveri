module {
  vv.model @request : !vv.record<accepted: i1, queued: i1, done: i1> {
    vv.init {
      %0 = arith.constant false loc("examples/properties/models/request.verify.py":4:44)
      %1 = arith.constant false loc("examples/properties/models/request.verify.py":4:58)
      %2 = arith.constant false loc("examples/properties/models/request.verify.py":4:70)
      %3 = vv.construct(%0, %1, %2) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.verify.py":4:22)
      vv.yield %3 : !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.verify.py":4:22)
    } loc("examples/properties/models/request.verify.py":4:22)
    vv.operation @accept = @accept loc("examples/properties/models/request.verify.py":5:5)
    vv.operation @finish = @finish loc("examples/properties/models/request.verify.py":6:5)
    vv.temporal "leads_to" attributes {kind = "leads_to"} {
    ^bb0(%s: !vv.record<accepted: i1, queued: i1, done: i1>):
      %0 = vv.field %s {field = "accepted"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1 loc("examples/properties/models/request.verify.py":8:26)
      %1 = vv.field %s {field = "done"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1 loc("examples/properties/models/request.verify.py":8:48)
      vv.yield %0, %1 : i1, i1 loc("examples/properties/models/request.verify.py":8:5)
    } loc("examples/properties/models/request.verify.py":8:5)
  } loc("examples/properties/models/request.verify.py":4:1)

  func.func @accept(%arg0: !vv.record<accepted: i1, queued: i1, done: i1>) -> !vv.record<accepted: i1, queued: i1, done: i1> {
    %0 = vv.field %arg0 {field = "accepted"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1 loc("examples/properties/models/request.py":12:12)
    %1 = arith.constant false loc("examples/properties/models/request.py":12:8)
    %2 = vv.cmp %0, %1 {predicate = "eq"} : i1, i1 loc("examples/properties/models/request.py":12:8)
    %3 = scf.if %2 -> (!vv.record<accepted: i1, queued: i1, done: i1>) {
      %4 = arith.constant true loc("examples/properties/models/request.py":13:22)
      %5 = arith.constant true loc("examples/properties/models/request.py":14:20)
      %6 = vv.field %arg0 {field = "done"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1 loc("examples/properties/models/request.py":12:5)
      %7 = vv.construct(%4, %5, %6) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.py":12:5)
      scf.yield %7 : !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.py":12:5)
    } else {
      scf.yield %arg0 : !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.py":12:5)
    } loc("examples/properties/models/request.py":12:5)
    return %3 : !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.verify.py":5:5)
  } loc("examples/properties/models/request.py":11:1)

  func.func @finish(%arg0: !vv.record<accepted: i1, queued: i1, done: i1>) -> !vv.record<accepted: i1, queued: i1, done: i1> {
    %0 = vv.field %arg0 {field = "queued"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1 loc("examples/properties/models/request.py":6:55)
    vv.require %0 loc("examples/properties/models/request.verify.py":6:5)
    %1 = arith.constant true loc("examples/properties/models/request.py":18:14)
    %2 = arith.constant false loc("examples/properties/models/request.py":19:16)
    %3 = vv.field %arg0 {field = "accepted"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1 loc("examples/properties/models/request.verify.py":6:5)
    %4 = vv.construct(%3, %2, %1) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.verify.py":6:5)
    return %4 : !vv.record<accepted: i1, queued: i1, done: i1> loc("examples/properties/models/request.verify.py":6:5)
  } loc("examples/properties/models/request.py":17:1)
}
