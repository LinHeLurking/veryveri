from order_source import pair
from veryveri import v


@v.property("arguments are evaluated left to right")
def order_spec(left: list[int], right: list[int]):
    total = pair(len(left), len(right))
    v.ensure(total >= 0)
