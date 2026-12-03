from veryveri import v
from ledger_model import Balances, read_balance, transfer

with v.model(initial=Balances(debit=1, credit=0)):
    v.operation(transfer)
    v.operation(read_balance)
    v.invariant(lambda s: s.debit + s.credit == 1)
