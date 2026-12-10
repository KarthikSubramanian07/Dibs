# Candidates

A candidate is one proposed change to Git's xdiff library, in the form the
OptimizationBench task `git-history-change-summary` accepts: the 15 editable
files, complete, and nothing else.

```
candidates/
  <name>/
    xdiff/
      xdiff.h      xdiffi.c    xdiffi.h   xemit.c     xemit.h
      xhistogram.c xinclude.h  xmacros.h  xmerge.c    xpatience.c
      xprepare.c   xprepare.h  xtypes.h   xutils.c    xutils.h
```

Rules, all enforced by the benchmark's own source policy when the candidate
is exported, not by this repository:

- Exactly these 15 files. No file added, none removed, at most 2,000,000 bytes.
- Every file is complete. A file the candidate does not change is the pristine
  file, byte for byte.
- The pristine files are Git v2.56.0, commit
  `a018953688f1b10bddf91bff8747068f5f4746a4`, directory `xdiff/`.
- `<name>` is lower case letters, digits, dots, dashes and underscores.

The name `baseline` is reserved. It means "no candidate": the pipeline scores
the untouched tree from the task image, which is the control run.

To score a candidate, push the branch that holds it and start the workflow:

```sh
gh workflow run bench-judge.yml -f ref=<branch> -f candidate=<name> -f mode=provisional
```

## Licence of the files in here

Everything under `candidates/*/xdiff/` is a copy of, or a change to, LibXDiff
as shipped in Git. Those files are under the GNU Lesser General Public License,
version 2.1 or later, and keep their original headers. The MIT licence of this
repository does not apply to them.

## smoke-sizeof

The smallest real change that still goes through every stage of the pipeline.
It is a pipeline proof, not an optimization claim.

`xdl_emit_diffrec()` in `xutils.c` appends the marker
`\ No newline at end of file` when a record lacks a final newline, and measured
the marker with `strlen()` each time. The candidate names the marker with a
macro and takes its length with `sizeof`, a compile-time constant. One file
changes, 8 lines added and 2 removed. An optimizing compiler folds the original
`strlen()` on a literal anyway, so no speedup is expected and none is claimed.

Checked before it was committed, on macOS with Apple clang:

- Git v2.56.0 builds with the candidate files under `-O2 -Wall -Werror`.
- The pristine and the candidate `git diff-tree --stdin` print byte-identical
  output over all 2,210 non-merge commits of `pallets/click`, for each of:
  `-p`, `--shortstat`, `-p --histogram`, `-p --patience`,
  `-p --ignore-all-space` and `-p -U32767`. The changed line runs in that
  corpus: the `-p` output holds 19 no-newline markers.
