"""An ordinary pytest test in the same project; it must keep working."""

from ledger import withdraw


def test_withdraw():
    assert withdraw(10, 3) == 7
