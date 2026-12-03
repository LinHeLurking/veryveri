from clamp import clamp_positive
from veryveri import v


@v.property("the caught guard is a path of its own")
def clamp_spec(x: int):
    # The function's own contract claims are the ones under test; calling it
    # here is what brings it into the module.
    clamp_positive(x)
