"""A scaling law for teams of coding agents.

Part 1 (:mod:`dibs_model.collisions`, :mod:`dibs_model.montecarlo`): the
probability that parallel changes touch the same code unit, in closed form
and by simulation.

Part 2 (:mod:`dibs_model.speedup`, :mod:`dibs_model.fit`): team speedup as a
Universal Scalability Law whose coherence cost is derived from Part 1, and
what a handful of published points can and cannot say about it.

Part 3 (:mod:`dibs_model.frontier`): the three laws fitted to Replit's 96
published points, held-out prediction, cost per unit of speedup, and the
file versus function ownership prediction for Git.

``python -m dibs_model.report`` regenerates ``results/model/`` (JSON and SVG
figures). The derivations are in ``docs/MODEL.md``.
"""

__version__ = "0.1.0"
