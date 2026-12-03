// (c) `all` over a literal sequence: true and false cases.
func.func @all_true() {
  %one = vv.int.const 1
  %two = vv.int.const 2
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %a = vv.seq.append %none, %one : !vv.seq<!vv.int>, !vv.int
  %b = vv.seq.append %a, %two : !vv.seq<!vv.int>, !vv.int
  %all = vv.quantify %b {kind = "all", binder = "e"} : !vv.seq<!vv.int> -> i1 {
  ^bb0(%e: !vv.int):
    %zero = vv.int.const 0
    %positive = vv.cmp %e, %zero {predicate = "sgt"} : !vv.int, !vv.int
    vv.yield %positive : i1
  } loc("q.c":8:10)
  vv.ensure %all result %all : i1 loc("q.c":9:3)
  return
}
func.func @all_false() {
  %one = vv.int.const 1
  %minus = vv.int.const -1
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %a = vv.seq.append %none, %one : !vv.seq<!vv.int>, !vv.int
  %b = vv.seq.append %a, %minus : !vv.seq<!vv.int>, !vv.int
  %all = vv.quantify %b {kind = "all", binder = "e"} : !vv.seq<!vv.int> -> i1 {
  ^bb0(%e: !vv.int):
    %zero = vv.int.const 0
    %positive = vv.cmp %e, %zero {predicate = "sgt"} : !vv.int, !vv.int
    vv.yield %positive : i1
  } loc("q.c":20:10)
  vv.ensure %all result %all : i1 loc("q.c":21:3)
  return
}
