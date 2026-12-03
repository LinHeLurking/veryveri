// The ledger model of DESIGN §7.2 / §7.2.1, in the canonical syntax of
// tests/ir/contracts.mlir, with the source operation bodies the backend reads.
//
// `transfer` moves one unit from debit to credit while the account is in debit;
// `read_balance` observes the balance without changing the state.  Registering
// `transfer` as one operation means the withdrawal and the deposit are one
// atomic step for this model: the intermediate state where the unit has left
// debit but not reached credit does not exist (DESIGN §7.2.1).

func.func @transfer(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.record<debit: !vv.int, credit: !vv.int> {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %zero = vv.int.const 0
  %positive = vv.cmp %debit, %zero {predicate = "sgt"} : !vv.int, !vv.int
  vv.require %positive
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %one = vv.int.const 1
  %debitAfter = vv.sub %debit, %one : !vv.int
  %creditAfter = vv.add %credit, %one : !vv.int
  %next = vv.construct(%debitAfter, %creditAfter) {fields = ["debit", "credit"]} : (!vv.int, !vv.int) -> !vv.record<debit: !vv.int, credit: !vv.int>
  return %next : !vv.record<debit: !vv.int, credit: !vv.int>
}

func.func @read_balance(%s: !vv.record<debit: !vv.int, credit: !vv.int>) -> !vv.int {
  %debit = vv.field %s {field = "debit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %credit = vv.field %s {field = "credit"} : !vv.record<debit: !vv.int, credit: !vv.int> -> !vv.int
  %sum = vv.add %debit, %credit : !vv.int
  return %sum : !vv.int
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
}
