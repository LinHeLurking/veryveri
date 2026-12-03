from pricing import asserted, commented, logged, missing_entry, quoted, swallowed
from veryveri import v


@v.property("guard fixtures are analysed through their contracts")
def guard_specs(cost: int, rate: int, value: int):
    quoted(cost, rate)
    missing_entry(cost)
    logged(value)
    asserted(cost)
    commented(cost)
    swallowed(value)
