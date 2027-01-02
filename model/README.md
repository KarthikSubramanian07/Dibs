# dibs-model

A scaling law for teams of coding agents: how often parallel changes
collide, what that costs a team, and what Replit's 96 published points on
team size do and do not say about it. The derivation, the results and the
limits are in [`docs/MODEL.md`](../docs/MODEL.md).

```
uv sync
uv run pytest                         # formulas, simulator, fits, loaders
uv run python -m dibs_model.report    # writes ../results/model/
uv run python -m dibs_model.capacity  # agent capacity per repository
uv run python -m dibs_model.prereg    # the xdiff pre-registration (no overwrite)
```

`.python-version` names the exact Python the committed results were made with.
A uv that says it cannot find it is older than that Python: update uv.

| Module | What |
| --- | --- |
| `collisions.py` | Closed-form collision probabilities: pairs, teams, granularity. |
| `montecarlo.py` | A seeded simulator the formulas are tested against. |
| `speedup.py` | The round model and the Universal Scalability Law it reduces to, with `kappa = phi r c / 2`. |
| `fit.py` | Fits to the six whole numbers of the Replit Missions announcement, with rounding-consistent ranges. |
| `frontier.py` | The 96-point dataset, Amdahl, USL and the joint collision law, profile intervals, held-out error, cost per unit gained, the ownership prediction. |
| `replay.py` | Loader for measured collision data from repository history (`results/replay/summary.json`). |
| `report.py` | Writes `results/model/` with provenance. |
| `capacity.py` | Agent capacity of a codebase from measured pair overlap: closed form, readers for collision files and the fleet summary, `results/model/capacity.json`. |
| `prereg.py` | The pre-registered prediction for the live xdiff experiment, `results/model/prereg.json`. Refuses to overwrite it. |
| `figures.py` | The SVG figures. |

Data and sources: [`data/README.md`](data/README.md). Simulated or
synthetic inputs are stamped as such in the files themselves.
