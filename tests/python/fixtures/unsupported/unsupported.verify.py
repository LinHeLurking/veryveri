from loopy import labels, sign, sum_loop
from veryveri import v


@v.property("unmodelled constructs become explicit gaps")
def gap_spec(values: list[int]):
    total = sum_loop(values)
    kind = sign(total)
    labels(values)
    if total > 0:
        v.ensure(kind != "")
    v.ensure(total >= 0)
    for entry in values:
        v.ensure(entry >= 0)
