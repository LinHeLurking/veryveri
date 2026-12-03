// Acceptance case (e): the request model with the `done` assignment removed.
//
// `finish` still dequeues the request, but it no longer sets `done`.  Under the
// same fixed weak fairness `finish` is scheduled and returns, the queue is
// empty afterwards, and the request stays incomplete: TLC must produce a loop
// trace in which `finish` ran and `accepted` held forever while `done` never
// became true.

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
  %done = vv.field %s {field = "done"} : !vv.record<accepted: i1, queued: i1, done: i1> -> i1
  %false = arith.constant false
  %next = vv.construct(%accepted, %false, %done) {fields = ["accepted", "queued", "done"]} : (i1, i1, i1) -> !vv.record<accepted: i1, queued: i1, done: i1>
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
