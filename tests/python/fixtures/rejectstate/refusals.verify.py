from account import Account, close_bad, close_good, close_unverifiable
from veryveri import v


@v.property("closing leaves the balance alone on rejection")
def close_specs(account: Account):
    close_bad(account)
    close_good(account)
    close_unverifiable(account)
