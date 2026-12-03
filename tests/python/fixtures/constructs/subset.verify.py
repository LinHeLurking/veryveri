from shapes import (
    Point,
    Row,
    adjacent_distinct,
    all_positive,
    arithmetic,
    choose,
    combine,
    compare,
    count,
    field_of,
    first_id,
    lookup,
    squared,
)
from veryveri import v


@v.property("every construct of the supported slice lowers to dialect ops")
def subset_spec(rows: list[Row], table: dict[str, int], point: Point, flag: bool):
    v.require(flag)
    total = arithmetic(point.x, 3)
    within = compare(total, point.y)
    both = combine(flag, total)
    picked = choose(within, total, point.y)
    n = count(rows)
    ident = first_id(rows)
    looked_up = lookup(table, ident)
    x = field_of(point)
    positive = all_positive(rows)
    distinct = adjacent_distinct(rows)
    squared(total)
    v.ensure(total >= 0 and n >= 0 and x >= 0)
    v.ensure(distinct == distinct)
    v.ensure(positive or both or picked >= looked_up)
    v.ensure(not positive or flag)
    v.ensure(ident != "")
