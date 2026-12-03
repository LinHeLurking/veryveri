// C++ properties lower branches to `cf.cond_br`/`cf.br`: the observation
// point sits in a CFG block, and its branch condition is a hypothesis.
func.func @classify(%arg0: !vv.int) -> !vv.int {
  %0 = vv.int.const 0 loc("b.cpp":2:10)
  %1 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("b.cpp":2:10)
  cf.cond_br %1, ^then1, ^else2 loc("b.cpp":2:3)
^then1:
  %2 = vv.int.const 1 loc("b.cpp":3:12)
  cf.br ^join3(%2 : !vv.int) loc("b.cpp":3:5)
^else2:
  %3 = vv.int.const -1 loc("b.cpp":4:12)
  cf.br ^join3(%3 : !vv.int) loc("b.cpp":4:5)
^join3(%4: !vv.int):
  return %4 : !vv.int loc("b.cpp":5:3)
} loc("b.cpp":1:1)

func.func @branches(%arg0: !vv.int) attributes {vv.dependencies = ["classify"]} {
  %0 = vv.int.const 0 loc("b.cpp":6:9)
  %1 = vv.cmp %arg0, %0 {predicate = "ne"} : !vv.int, !vv.int loc("b.cpp":6:9)
  vv.require %1 {vv.reason = "x != 0"} loc("b.cpp":6:3)
  %2 = vv.cmp %arg0, %0 {predicate = "sgt"} : !vv.int, !vv.int loc("b.cpp":7:9)
  cf.cond_br %2, ^then1, ^else2 loc("b.cpp":7:3)
^then1():
  %3 = vv.call @classify(%arg0) : (!vv.int) -> (!vv.int) loc("b.cpp":8:14)
  %4 = vv.int.const 1 loc("b.cpp":8:24)
  %5 = vv.cmp %3, %4 {predicate = "eq"} : !vv.int, !vv.int loc("b.cpp":8:22)
  vv.ensure %5 {vv.predicate = "classify(x) == 1"} loc("b.cpp":8:5)
  cf.br ^join3 loc("b.cpp":9:3)
^else2():
  %6 = vv.call @classify(%arg0) : (!vv.int) -> (!vv.int) loc("b.cpp":10:14)
  %7 = vv.int.const -1 loc("b.cpp":10:25)
  %8 = vv.cmp %6, %7 {predicate = "eq"} : !vv.int, !vv.int loc("b.cpp":10:22)
  vv.ensure %8 {vv.predicate = "classify(x) == -1"} loc("b.cpp":10:5)
  cf.br ^join3 loc("b.cpp":11:3)
^join3():
  return loc("b.cpp":12:3)
} loc("b.cpp":1:1)
