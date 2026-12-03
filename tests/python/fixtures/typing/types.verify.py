from models import Account, Nested, Row
from veryveri import v


@v.property("annotations map to shared types")
def types_spec(
    account: Account,
    rows: list[Row],
    table: dict[str, int],
    ids: set[str],
    flag: bool,
    text: str,
    amount: int,
    nested: Nested,
    mystery,
):
    v.ensure(flag)
    v.ensure(amount >= 0)
    v.ensure(text != "")
    v.ensure(len(rows) >= 0)
    v.ensure(len(table) >= 0)
    v.ensure(len(ids) >= 0)
    v.ensure(len(nested.tags) >= 0)
    v.ensure(account.balance == amount)
