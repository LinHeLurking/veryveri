// The request model of DESIGN §7.3 and mlir-migration.md item 4.
//
// `accept` enqueues an accepted request, `finish` dequeues it and sets `done`.
// `finish`'s declared enabled condition is `queued`: the source `task finish
// when ready` is the precondition the body carries.  Under the runtime's fixed
// weak fairness `finish` is scheduled eventually once it stays enabled, so
// `accepted leads_to done` holds.

func.func @accept(%s: !vv.record<accepted: i1, queued: i1, done: i1>) -> !vv.record<accepted: i1, queued: i1, done: i1> {
  %accepted = vv.field %s {field = "accepted"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
  %false = arith.constant false
  %free = vv.cmp %accepted, %false {predicate = "eq"} : i1, i1
  %done = vv.field %s {field = "done"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
  %true = arith.constant true
  %next = scf.if %free -> (!vv.record<accepted: i1, queued: i1, done: i1>) {
    %acceptedNext = vv.construct(%true, %true, %done) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1>
    scf.yield %acceptedNext : !vv.record<accepted: i1, queued: i1, done: i1>
  } else {
    scf.yield %s : !vv.record<accepted: i1, queued: i1, done: i1>
  }
  return %next : !vv.record<accepted: i1, queued: i1, done: i1>
}

func.func @finish(%s: !vv.record<accepted: i1, queued: i1, done: i1>) -> !vv.record<accepted: i1, queued: i1, done: i1> {
  %queued = vv.field %s {field = "queued"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
  vv.require %queued
  %accepted = vv.field %s {field = "accepted"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
  %false = arith.constant false
  %true = arith.constant true
  %next = vv.construct(%accepted, %false, %true) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1>
  return %next : !vv.record<accepted: i1, queued: i1, done: i1>
}

vv.model @request : !vv.record<accepted: i1, queued: i1, done: i1> {
  vv.init {
    %false = arith.constant false
    %state = vv.construct(%false, %false, %false) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1>
    vv.yield %state : !vv.record<accepted: i1, queued: i1, done: i1>
  }
  vv.operation @accept = @accept
  vv.operation @finish = @finish
  vv.temporal "AcceptedCompletes" attributes {kind = "leads_to"} {
  ^bb0(%s: !vv.record<accepted: i1, queued: i1, done: i1>):
    %accepted = vv.field %s {field = "accepted"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
    %done = vv.field %s {field = "done"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
    vv.yield %accepted, %done : i1, i1
  }
}
