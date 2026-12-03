// Round-trip coverage for every operation and type the shared IR defines.
// Both frontends emit exactly this syntax; a mismatch here is a shared-IR bug.

func.func @withdraw(%balance: !vv.int, %amount: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %nonneg
  %before = vv.snapshot %balance : !vv.int
  %old = vv.old %before : !vv.snapshot<!vv.int>
  %after = vv.sub %old, %amount : !vv.int
  %ok = vv.cmp %after, %zero {predicate = "slt"} : !vv.int, !vv.int
  vv.ensure %ok result %after : !vv.int
  return %after : !vv.int
}

func.func @rejecting(%value: !vv.int) {
  %zero = vv.int.const 0
  %ok = vv.cmp %value, %zero {predicate = "sge"} : !vv.int, !vv.int
  vv.require %ok {on_reject}
  vv.observe {kind = "entry"} from %value : !vv.int
  vv.ensure %ok {on = "reject"}
  return
}

func.func @records(%rows: !vv.seq<!vv.record<id: !vv.string>>) -> !vv.seq<!vv.int> {
  %ids = vv.call @ids(%rows) : (!vv.seq<!vv.record<id: !vv.string>>) -> !vv.seq<!vv.int>
  %note = vv.opaque_call "native.batch"(%rows) {local_contract = "pure"} : (!vv.seq<!vv.record<id: !vv.string>>) -> !vv.seq<!vv.int>
  vv.trust_scope attributes {reason = "reviewed", audit_status = "approved", audit_digest = "sha256:0"} {
    vv.yield
  }
  %gap = vv.unsupported {what = "dynamic dispatch"} : !vv.map<!vv.string, !vv.int>
  return %ids : !vv.seq<!vv.int>
}

func.func @shapes(%rows: !vv.seq<!vv.record<id: !vv.string, amount: !vv.int>>,
                  %names: !vv.map<!vv.string, !vv.int>) -> i1 {
  %zero = vv.int.const 0
  %one = vv.int.const 1
  %n = vv.len %rows : !vv.seq<!vv.record<id: !vv.string, amount: !vv.int>>
  %id = vv.index %rows, %zero : !vv.seq<!vv.record<id: !vv.string, amount: !vv.int>>, !vv.int -> !vv.record<id: !vv.string, amount: !vv.int>
  %name = vv.field %id {field = "id"} : !vv.record<id: !vv.string, amount: !vv.int> -> !vv.string
  %amount = vv.field %id {field = "amount"} : !vv.record<id: !vv.string, amount: !vv.int> -> !vv.int
  %active = vv.string.const "active"
  %account = vv.construct(%amount, %name) {fields = ["amount", "id"]} : (!vv.int, !vv.string) -> !vv.record<id: !vv.string, amount: !vv.int>
  %looked = vv.index %names, %active : !vv.map<!vv.string, !vv.int>, !vv.string -> !vv.int
  %indices = vv.range %zero, %n : !vv.int, !vv.int -> !vv.seq<!vv.int>
  %distinct = vv.quantify %rows {kind = "all", binder = "row"} : !vv.seq<!vv.record<id: !vv.string, amount: !vv.int>> -> i1 {
  ^bb0(%row: !vv.record<id: !vv.string, amount: !vv.int>):
    %other = vv.field %row {field = "amount"} : !vv.record<id: !vv.string, amount: !vv.int> -> !vv.int
    %cmp = vv.cmp %other, %amount {predicate = "ne"} : !vv.int, !vv.int
    vv.yield %cmp : i1
  }
  %same = vv.cmp %looked, %one {predicate = "eq"} : !vv.int, !vv.int
  return %same : i1
}

func.func private @ids(%rows: !vv.seq<!vv.record<id: !vv.string>>) -> !vv.seq<!vv.int>
