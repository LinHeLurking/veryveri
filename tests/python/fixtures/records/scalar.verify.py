from veryveri import v


@v.property("the scalar path is unchanged")
def scalar_control(x: int):
    v.require(x > 0)
    v.ensure(x >= 1)
