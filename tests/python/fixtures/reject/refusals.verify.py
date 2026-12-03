from refusals import accepts, never_rejects, wrong_reject
from veryveri import v


@v.property("rejection contracts are analysed through their callees")
def refusal_specs(x: int):
    accepts(x)
    wrong_reject(x)
    never_rejects(x)
