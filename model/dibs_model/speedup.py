"""Team speedup: the Universal Scalability Law with a derived coherence cost.

The Universal Scalability Law (Gunther) gives the capacity of ``n`` workers
relative to one:

    C(n) = n / (1 + sigma (n - 1) + kappa n (n - 1)).

``sigma`` is contention: work that only one worker can do at a time.
``kappa`` is coherence: work that every pair of workers causes. Amdahl's law
is the special case ``kappa = 0``.

In most uses ``kappa`` is a free parameter. Here it is tied to Part 1. A
round of ``n`` parallel changes loses work to collisions, the lost work is
redone, and redo that holds up the trunk makes everyone wait. Counting that
time gives the same functional form with

    kappa = phi r c / 2,    sigma = sigma0 + (1 - phi) r c / 2,

where ``c`` is the pair collision probability from
:mod:`dibs_model.collisions`, ``r`` the work redone per collision in units of
one task, and ``phi`` the share of redo that blocks the team. The derivation
and its assumptions are in ``docs/MODEL.md``, Part 2.

Absolute speedup is ``S(n) = single * C(n)``, with ``single`` the multiplier
that one agent reaches alone.
"""

from __future__ import annotations

import math
from collections.abc import Callable
from dataclasses import dataclass

import numpy as np
from numpy.typing import ArrayLike, NDArray

Array = NDArray[np.float64]


@dataclass(frozen=True)
class Usl:
    """Parameters of the Universal Scalability Law."""

    sigma: float
    """Contention, from 0 to 1."""
    kappa: float
    """Coherence, 0 or more."""

    def __post_init__(self) -> None:
        if not 0.0 <= self.sigma <= 1.0:
            raise ValueError("sigma must lie in [0, 1]")
        if self.kappa < 0.0:
            raise ValueError("kappa must be non-negative")

    def capacity(self, n: ArrayLike) -> Array:
        """Capacity of ``n`` agents relative to one agent."""
        agents = np.asarray(n, dtype=np.float64)
        return agents / (1.0 + self.sigma * (agents - 1.0) + self.kappa * agents * (agents - 1.0))

    def peak_agents(self) -> float:
        """Team size with the highest capacity, ``sqrt((1 - sigma) / kappa)``.

        Setting the derivative of ``C(n)`` to zero gives
        ``kappa n^2 = 1 - sigma``. Without coherence cost the curve never
        turns down and the result is infinity.
        """
        if self.kappa <= 0.0:
            return math.inf
        return max(1.0, math.sqrt((1.0 - self.sigma) / self.kappa))

    def peak_capacity(self) -> float:
        """Highest capacity: at the peak, or the ceiling ``1 / sigma`` without one."""
        peak = self.peak_agents()
        if math.isfinite(peak):
            return float(self.capacity(peak))
        return 1.0 / self.sigma if self.sigma > 0.0 else math.inf


def amdahl_capacity(n: ArrayLike, sigma: float) -> Array:
    """Amdahl's law, the Universal Scalability Law without coherence cost."""
    return Usl(sigma, 0.0).capacity(n)


def speedup(n: ArrayLike, single: float, usl: Usl) -> Array:
    """Absolute speedup of ``n`` agents: single-agent multiplier times capacity."""
    return single * usl.capacity(n)


def crossover_agents(a: Usl, b: Usl) -> float:
    """Team size beyond which ``b`` has more capacity than ``a``.

    Equating the two denominators gives
    ``(n - 1) [(sigma_a - sigma_b) + (kappa_a - kappa_b) n] = 0``, so apart
    from ``n = 1`` the curves cross at

        n = (sigma_b - sigma_a) / (kappa_a - kappa_b).

    This is the trade a coordinator makes: it pays some contention (the
    gate) to remove coherence cost. Returns infinity when ``b`` never
    overtakes ``a`` and 1 when ``b`` is ahead from the start.
    """
    d_sigma = b.sigma - a.sigma
    d_kappa = a.kappa - b.kappa
    if d_kappa <= 0.0:
        return 1.0 if (d_kappa == 0.0 and d_sigma < 0.0) else math.inf
    return max(1.0, d_sigma / d_kappa)


# --------------------------------------------------------------------------
# The mechanistic term
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class CollisionCost:
    """What collisions cost a team, in the units of the round model."""

    pair_probability: float
    """``c``: probability that two concurrent changes collide (Part 1)."""
    redo: float
    """``r``: work redone per collision, as a fraction of one task."""
    serial_share: float
    """``phi``: share of that redo during which the rest of the team waits."""

    def __post_init__(self) -> None:
        if not 0.0 <= self.pair_probability <= 1.0:
            raise ValueError("pair_probability must lie in [0, 1]")
        if self.redo < 0.0:
            raise ValueError("redo must be non-negative")
        if not 0.0 <= self.serial_share <= 1.0:
            raise ValueError("serial_share must lie in [0, 1]")

    @property
    def kappa(self) -> float:
        """Coherence coefficient ``phi r c / 2``."""
        return self.serial_share * self.redo * self.pair_probability / 2.0

    @property
    def sigma(self) -> float:
        """Contention added by redo that does not block the team, ``(1 - phi) r c / 2``."""
        return (1.0 - self.serial_share) * self.redo * self.pair_probability / 2.0


def round_time(
    n: ArrayLike,
    sigma0: float,
    lost: Callable[[Array], Array],
    redo: float,
    serial_share: float,
) -> Array:
    """Elapsed time for ``n`` agents to finish ``n`` tasks, in single-task units.

    One round of the model:

    * each agent does one task, of which a share ``sigma0`` needs a resource
      that serves one agent at a time: ``1 + sigma0 (n - 1)``;
    * ``lost(n)`` changes are rejected and each costs ``redo`` of a task;
    * a share ``serial_share`` of that redo holds up everyone, the rest is
      done by the affected agent while the others carry on, so it is spread
      over ``n`` agents.

    ``lost`` can be the pair-count law ``c n (n - 1) / 2`` (which gives the
    Universal Scalability Law exactly) or any other count, for example the
    simulated number of rejected changes.
    """
    agents = np.asarray(n, dtype=np.float64)
    rework = redo * lost(agents)
    return (
        1.0
        + sigma0 * (agents - 1.0)
        + serial_share * rework
        + (1.0 - serial_share) * rework / agents
    )


def mechanistic_capacity(
    n: ArrayLike,
    sigma0: float,
    lost: Callable[[Array], Array],
    redo: float,
    serial_share: float,
) -> Array:
    """Capacity ``n / round_time`` of the round model."""
    agents = np.asarray(n, dtype=np.float64)
    return agents / round_time(agents, sigma0, lost, redo, serial_share)


def pair_count_loss(pair_probability: float) -> Callable[[Array], Array]:
    """Lost changes per round under the pair-count law, ``c n (n - 1) / 2``.

    One rejected change per colliding pair. Exact in expectation for the
    number of colliding pairs, and an upper bound on rejected changes: three
    agents on one unit are three pairs but only two rejections.
    """

    def lost(agents: Array) -> Array:
        return pair_probability * agents * (agents - 1.0) / 2.0

    return lost


def usl_from_collisions(sigma0: float, cost: CollisionCost) -> Usl:
    """The law that the round model reduces to under the pair-count loss."""
    return Usl(sigma=min(1.0, sigma0 + cost.sigma), kappa=cost.kappa)


def with_fewer_collisions(usl: Usl, factor: float, collision_share_of_sigma: float = 0.0) -> Usl:
    """The law after collisions are cut by ``factor``.

    ``kappa`` is collision cost only, so it is divided by the factor. Of
    ``sigma`` only the part that is collision redo shrinks. That part is not
    identified by a speedup curve, so the caller states it:
    ``collision_share_of_sigma = 0`` is the cautious reading (contention is
    all queueing) and ``1`` the generous one (contention is all redo).
    """
    if factor <= 0.0:
        raise ValueError("factor must be positive")
    if not 0.0 <= collision_share_of_sigma <= 1.0:
        raise ValueError("collision_share_of_sigma must lie in [0, 1]")
    kept = usl.sigma * (1.0 - collision_share_of_sigma)
    cut = usl.sigma * collision_share_of_sigma / factor
    return Usl(sigma=kept + cut, kappa=usl.kappa / factor)


def implied_blocking_redo(kappa: float, pair_probability: float) -> float:
    """The product ``phi r`` that a fitted ``kappa`` implies for a measured ``c``.

    ``phi r = 2 kappa / c``. It is a share of one task, so a value far above
    one means collisions cannot account for the fitted coherence cost and
    the mechanistic reading is wrong for that system.
    """
    if pair_probability <= 0.0:
        return math.inf if kappa > 0.0 else 0.0
    return 2.0 * kappa / pair_probability
