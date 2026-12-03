from batch import Row, unique_ids
from veryveri import v


@v.property('unique_ids agrees with pairwise ID comparisons')
def unique_ids_spec(rows: list[Row]):
    before = v.snapshot(rows)
    result = unique_ids(rows)
    distinct = all(before[i]['id'] != before[j]['id']
                   for i in range(len(before)) for j in range(i + 1, len(before)))
    v.ensure(result == distinct)
