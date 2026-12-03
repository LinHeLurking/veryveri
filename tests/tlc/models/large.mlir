// A deliberately large finite model, used by the acceptance case that checks a
// budget stop (DESIGN §9: reaching a resource budget reports the actual
// exploration and the stop reason instead of a completed check).
//
// Four independent integer fields in -8..8 give 17^4 reachable states, one
// step per field per direction.  The invariant holds in every reachable state;
// an exploration of this model cannot finish inside a small time budget.

func.func @inc_a(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.add %value, %one : !vv.int
  %bound = vv.int.const 8
  %room = vv.cmp %value, %bound {predicate = "slt"} : !vv.int, !vv.int
  vv.require %room
  %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%next, %b, %c, %d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @dec_a(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.sub %value, %one : !vv.int
  %bound = vv.int.const -8
  %room = vv.cmp %value, %bound {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %room
  %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%next, %b, %c, %d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @inc_b(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.add %value, %one : !vv.int
  %bound = vv.int.const 8
  %room = vv.cmp %value, %bound {predicate = "slt"} : !vv.int, !vv.int
  vv.require %room
  %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%a, %next, %c, %d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @dec_b(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.sub %value, %one : !vv.int
  %bound = vv.int.const -8
  %room = vv.cmp %value, %bound {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %room
  %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%a, %next, %c, %d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @inc_c(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.add %value, %one : !vv.int
  %bound = vv.int.const 8
  %room = vv.cmp %value, %bound {predicate = "slt"} : !vv.int, !vv.int
  vv.require %room
  %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%a, %b, %next, %d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @dec_c(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.sub %value, %one : !vv.int
  %bound = vv.int.const -8
  %room = vv.cmp %value, %bound {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %room
  %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%a, %b, %next, %d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @inc_d(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.add %value, %one : !vv.int
  %bound = vv.int.const 8
  %room = vv.cmp %value, %bound {predicate = "slt"} : !vv.int, !vv.int
  vv.require %room
  %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%a, %b, %c, %next) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

func.func @dec_d(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  %value = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %next = vv.sub %value, %one : !vv.int
  %bound = vv.int.const -8
  %room = vv.cmp %value, %bound {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %room
  %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
  %state = vv.construct(%a, %b, %c, %next) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  return %state : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
}

vv.model @large : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> {
  vv.init {
    %zero_a = vv.int.const 0
    %zero_b = vv.int.const 0
    %zero_c = vv.int.const 0
    %zero_d = vv.int.const 0
    %initial = vv.construct(%zero_a, %zero_b, %zero_c, %zero_d) {fields = ["a", "b", "c", "d"]} : (!vv.int, !vv.int, !vv.int, !vv.int) -> !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
    vv.yield %initial : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>
  }
  vv.operation @inc_a = @inc_a
  vv.operation @dec_a = @dec_a
  vv.operation @inc_b = @inc_b
  vv.operation @dec_b = @dec_b
  vv.operation @inc_c = @inc_c
  vv.operation @dec_c = @dec_c
  vv.operation @inc_d = @inc_d
  vv.operation @dec_d = @dec_d
  vv.invariant "SumNonNegative" {
  ^bb0(%s: !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int>):
    %a = vv.field %s {field = "a"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
    %b = vv.field %s {field = "b"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
    %c = vv.field %s {field = "c"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
    %d = vv.field %s {field = "d"} : !vv.record<a: !vv.int, b: !vv.int, c: !vv.int, d: !vv.int> -> !vv.int
    %sum0 = vv.add %a, %b : !vv.int
    %sum1 = vv.add %sum0, %c : !vv.int
    %sum2 = vv.add %sum1, %d : !vv.int
    %limit = vv.int.const -40
    %ok = vv.cmp %sum2, %limit {predicate = "sge"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
}
