// Round-trip coverage for every operation and type the shared IR defines.
// Both frontends emit exactly this syntax; a mismatch here is a shared-IR bug.

func.func @withdraw(%balance: !vv.int, %amount: !vv.int) -> !vv.int {
  %zero = vv.int.const 0
  %nonneg = vv.cmp %amount, %zero {predicate = 3 : i64} : !vv.int, !vv.int
  vv.require %nonneg
  %before = vv.snapshot %balance : !vv.int
  %old = vv.old %before : !vv.snapshot<!vv.int>
  %after = vv.sub %old, %amount : !vv.int
  %ok = vv.cmp %after, %zero {predicate = 0 : i64} : !vv.int, !vv.int
  vv.ensure %ok result %after : !vv.int
  return %after : !vv.int
}

func.func @rejecting(%value: !vv.int) {
  %zero = vv.int.const 0
  %ok = vv.cmp %value, %zero {predicate = 3 : i64} : !vv.int, !vv.int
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

func.func private @ids(%rows: !vv.seq<!vv.record<id: !vv.string>>) -> !vv.seq<!vv.int>
