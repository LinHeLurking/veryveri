from batch import Row, deliver
from veryveri import v


@v.property('delivered rows have distinct IDs')
def delivery_spec(rows: list[Row]):
    delivered = deliver(rows)
    v.ensure(all(delivered[i]['id'] != delivered[j]['id']
                 for i in range(len(delivered)) for j in range(i + 1, len(delivered))))
