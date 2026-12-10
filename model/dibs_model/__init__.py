"""A scaling law for teams of coding agents.

Part 1 (:mod:`dibs_model.collisions`, :mod:`dibs_model.montecarlo`): the
probability that parallel changes touch the same code unit, in closed form
and by simulation.

Part 2 (:mod:`dibs_model.speedup`, :mod:`dibs_model.fit`): team speedup as a
Universal Scalability Law whose coherence cost is derived from Part 1, and
what a handful of published points can and cannot say about it.

``python -m dibs_model.report`` regenerates every figure and ``out/model.json``.
The derivations are in ``MODEL.md``.
"""

__version__ = "0.1.0"
