// A declared range must name a state field of the model and be a real interval;
// a malformed one would silently change what the checker explores.

func.func private @charge(%amount: !vv.int) -> !vv.int

// expected-error@+1 {{declares a range for "missing", which is not a field of the state}}
vv.model @unknown_field attributes {bounds = {missing = array<i64: 0, 10>}} : !vv.record<amount: !vv.int> {
  vv.init {
    %zero = vv.int.const 0
    %state = vv.construct(%zero) {fields = ["amount"]} : (!vv.int) -> !vv.record<amount: !vv.int>
    vv.yield %state : !vv.record<amount: !vv.int>
  }
}

// -----

// expected-error@+1 {{declares "amount" as [10, 0], which is empty}}
vv.model @empty_range attributes {bounds = {amount = array<i64: 10, 0>}} : !vv.record<amount: !vv.int> {
  vv.init {
    %zero = vv.int.const 0
    %state = vv.construct(%zero) {fields = ["amount"]} : (!vv.int) -> !vv.record<amount: !vv.int>
    vv.yield %state : !vv.record<amount: !vv.int>
  }
}

// -----

// expected-error@+1 {{expects the range of "amount" to be [lower, upper]}}
vv.model @half_range attributes {bounds = {amount = array<i64: 5>}} : !vv.record<amount: !vv.int> {
  vv.init {
    %zero = vv.int.const 0
    %state = vv.construct(%zero) {fields = ["amount"]} : (!vv.int) -> !vv.record<amount: !vv.int>
    vv.yield %state : !vv.record<amount: !vv.int>
  }
}
