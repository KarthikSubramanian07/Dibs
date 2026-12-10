# Data

| File | What | Measured by this project? |
| --- | --- | --- |
| `frontier_headcount.csv` | 96 published points: 4 tasks (NumPy, SQLite, SQLGlot, Git) x 6 models x 4 team sizes (1, 8, 16, 32), each with a median speedup and a dollar cost. | No. Published by Replit. |
| `published_points.json` | Six whole numbers printed in the Replit Missions announcement, with the sentence each was taken from. | No. Published by Replit. |
| `replay_example.synthetic.json` | A made-up repository in the replay input format. Used by tests only. | No. Synthetic, and stamped so. |

## `frontier_headcount.csv`

Source: Replit Frontier, "Throwing Headcount at the Problem", 2026-11-19,
<https://frontier.replit.com/throwing-headcount-at-the-problem/>. The numbers
are the data arrays of the chart component that the article ships,
<https://frontier.replit.com/_astro/SpeedupChart.Bm2tsHEe.js>.

`uv run python -m dibs_model.report` downloads that file again and compares
all 192 values (96 speedups, 96 costs) with this CSV, and refuses to continue
on any difference. The result of the last comparison, with the SHA-256 of
the file it read, is in `results/model/summary.json` under
`provenance.source_check`.

Columns:

- `task`, `task_subtitle`: the chart and its subtitle.
- `model_key`, `model`: the key used in the chart data and the model name.
- `agents`: team size.
- `median_speedup_x`: the median, over the task's workloads, of how much
  faster the optimised code runs than the original. One run per point. This
  is an outcome of the team's work, not a rate of work.
- `cost_usd`: the published cost of that run in US dollars.
- `speedup_ratio_vs_solo`, `cost_ratio_vs_solo`: the same row divided by the
  one-agent row of the same task and model, rounded. Arithmetic on the two
  columns above, not published values.

What the article says about the setup: every agent had 8 vCPUs, 16 GiB of
RAM and a two-hour window; all models ran at medium reasoning effort except
GPT-6 Luna at high; the coordinator was given no instructions on how to
organise the team; only the final branch at two hours was scored.
