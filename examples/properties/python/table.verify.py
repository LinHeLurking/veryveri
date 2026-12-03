from batch import Row, table_values
from veryveri import v


@v.property('table values have distinct IDs')
def table_spec(rows: list[Row]):
    values = table_values(rows)
    v.ensure(all(values[i]['id'] != values[j]['id']
                 for i in range(len(values)) for j in range(i + 1, len(values))))
