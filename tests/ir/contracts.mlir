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
  vv.trust_scope attributes {contract = "ensure normalized(result)", reason = "reviewed", audit_status = "approved", audit_digest = "sha256:0"} {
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

// A sequence is a value: it is built from the empty sequence by appends, and a
// loop that carries one value over it is a fold.
func.func @weakest(%levels: !vv.seq<!vv.int>, %own: !vv.int) -> !vv.int {
  %none = vv.seq.empty : !vv.seq<!vv.int>
  %one = vv.seq.append %none, %own : !vv.seq<!vv.int>, !vv.int
  %count = vv.len %one : !vv.seq<!vv.int>
  %least = vv.fold %levels, %own {binder = "dependency"} : !vv.seq<!vv.int>, !vv.int -> !vv.int {
  ^bb0(%dependency: !vv.int, %effective: !vv.int):
    %weaker = vv.cmp %dependency, %effective {predicate = "slt"} : !vv.int, !vv.int
    %next = scf.if %weaker -> (!vv.int) {
      scf.yield %dependency : !vv.int
    } else {
      scf.yield %effective : !vv.int
    }
    vv.yield %next : !vv.int
  }
  return %least : !vv.int
}

// Messages are built from values, not only from literals: a claim that needs
// to know how a diagnostic is assembled can still be decided.
func.func @message(%amount: !vv.int, %status: !vv.string) -> !vv.string {
  %prefix = vv.string.const "amount "
  %digits = vv.string.of_int %amount : !vv.int -> !vv.string
  %withAmount = vv.string.concat %prefix, %digits : !vv.string, !vv.string -> !vv.string
  %separator = vv.string.const ": "
  %first = vv.string.concat %withAmount, %separator : !vv.string, !vv.string -> !vv.string
  %whole = vv.string.concat %first, %status : !vv.string, !vv.string -> !vv.string
  return %whole : !vv.string
}

// A numeric state value declares the finite range the model is about; the
// checkers report the intersection of this and any budget they apply.
vv.model @priced attributes {bounds = {amount = array<i64: 0, 100>}} : !vv.record<amount: !vv.int, settled: i1> {
  vv.init {
    %zero = vv.int.const 0
    %closed = arith.constant false
    %state = vv.construct(%zero, %closed) {fields = ["amount", "settled"]} : (!vv.int, i1) -> !vv.record<amount: !vv.int, settled: i1>
    vv.yield %state : !vv.record<amount: !vv.int, settled: i1>
  }
  vv.operation @charge = @charge

  vv.invariant "AmountStaysInRange" {
  ^bb0(%state: !vv.record<amount: !vv.int, settled: i1>):
    %amount = vv.field %state {field = "amount"} : !vv.record<amount: !vv.int, settled: i1> -> !vv.int
    %zero = vv.int.const 0
    %nonneg = vv.cmp %amount, %zero {predicate = "sge"} : !vv.int, !vv.int
    vv.yield %nonneg : i1
  }
}

vv.model @ledger : !vv.record<debit: !vv.int, credit: !vv.int> {
  vv.init {
    %one = vv.int.const 1
    %zero = vv.int.const 0
    %state = vv.construct(%one, %zero) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
    vv.yield %state : !vv.record<debit: !vv.int, credit: !vv.int>
  }
  vv.operation @transfer = @transfer
  vv.operation @read_balance = @read_balance
  vv.env_action @message_loss : "messages may be dropped"
  vv.invariant "BalancesConserved" {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %sum = vv.add %debit, %credit : !vv.int
    %one = vv.int.const 1
    %ok = vv.cmp %sum, %one {predicate = "eq"} : !vv.int, !vv.int
    vv.yield %ok : i1
  }
  vv.temporal "AcceptedCompletes" attributes {kind = "leads_to"} {
  ^bb0(%s: !vv.record<debit: !vv.int, credit: !vv.int>):
    %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %zero = vv.int.const 0
    %from = vv.cmp %debit, %zero {predicate = "sgt"} : !vv.int, !vv.int
    %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
    %to = vv.cmp %credit, %zero {predicate = "sgt"} : !vv.int, !vv.int
    vv.yield %from, %to : i1, i1
  }
}

func.func private @transfer(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int>
func.func private @read_balance(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.int

func.func private @ids(%rows: !vv.seq<!vv.record<id: !vv.string>>) -> !vv.seq<!vv.int>

// A search loop: the result is true as soon as one element satisfies the
// predicate, and false on an empty sequence.  It carries no state between
// iterations, so it needs no invariant.
func.func @any_negative(%items: !vv.seq<!vv.int>) -> i1 {
  %zero = vv.int.const 0
  %found = vv.any %items {binder = "item"} : !vv.seq<!vv.int> {
  ^bb0(%item: !vv.int):
    %negative = vv.cmp %item, %zero {predicate = "slt"} : !vv.int, !vv.int
    vv.yield %negative : i1
  }
  return %found : i1
}
