"""Module doc."""
import os
from typing import List

X = 1
Y: int = 2
a, b = 1, 2

# comment for f
@decorator
def f(a, b=2) -> int:
    return a

async def g():
    pass

class Foo(Base):
    """Doc."""
    attr = 1

    def __init__(self):
        self.x = 1

    @property
    def val(self):
        return f(self.x)

    class Inner:
        pass

if __name__ == "__main__":
    f(1)
