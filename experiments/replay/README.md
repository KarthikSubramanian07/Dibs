# Merge replay

How often does parallel work collide, and at what grain: the line, the file,
or the function? Real repositories already hold the answer. Every merge
commit records two lines of work that went on at the same time and how they
were joined. This experiment replays those merges.

It has two halves:

1. **The corpus extractor** (`corpus/`, Go). It walks the history of a git
   repository and writes one JSON line for every merge with two parents:
   what each side changed, what git makes of the merge today, and what the
   maintainer actually committed.
2. **`dibs replay`** (Rust, in `crates/`). It reads that corpus and
   measures collisions at the level of the line, the file and the function.

This document covers the first half and the file format the two halves
share.

## Quick start

```sh
cd experiments/replay
make test          # go vet and the test suite
make git numpy     # clone, extract and spot-check two corpora
```

Output goes to `corpus/<repo>/` at the root of this repository (ignored by
git):

```
corpus/src/git.git/        private bare clone the extraction reads
corpus/git/merges.jsonl    the corpus, one merge per line
corpus/git/summary.json    counts and provenance
corpus/git/work.git/       trees that git merge-tree wrote (see auto_tree)
```

Without make:

```sh
cd experiments/replay/corpus
go build -o corpus .
git clone --bare --no-hardlinks https://github.com/numpy/numpy numpy.git
./corpus extract --repo numpy.git --out out/numpy --name numpy
./corpus verify  --repo numpy.git --corpus out/numpy/merges.jsonl
```

`corpus extract` flags:

| Flag | Default | Meaning |
| --- | --- | --- |
| `--repo DIR` | required | Repository to read. Bare or with a working tree. |
| `--out DIR` | required | Receives `merges.jsonl`, `summary.json` and the workspace. |
| `--name NAME` | from `--repo` | Stored in every record as `repo`. |
| `--rev REV` | `HEAD` | The history to walk. |
| `--workers N` | 4 | Merges processed at once. |
| `--limit N` | 0 | Stop after the N oldest two-parent merges. For trial runs. |
| `--force` | off | Discard a finished corpus in `--out` and start over. |
| `--keep-work` | off | Keep `work.git` so that `auto_tree` ids stay readable. |

An extraction can be stopped at any time (Ctrl-C, a closed terminal, a
crash). Run the same command again and it continues after the last complete
record. The finished file is the same, byte for byte, as an uninterrupted
run, with any number of workers.

While a run is unfinished the records are in `merges.jsonl.partial`, next to
a small `merges.jsonl.partial.state` file that names the git version. A
resume with a different git version is refused, because merge results can
differ between git releases and one corpus must not mix them. Use `--force`
to start over. The same applies after changing the extractor itself: the
records already written are kept as they are, so start over with `--force`.

## Method

For the revision given (`HEAD` by default) the extractor:

1. Lists every merge commit reachable from it in topological order, oldest
   first (`git log --merges --topo-order --reverse`). Merges with three or
   more parents are counted and skipped. The rest are numbered, and that
   numbering is the order of the output.
2. Marks the merges on the first-parent chain (`git rev-list --first-parent
   --merges`). On a project that merges topics into a main branch, these are
   the merges into the main branch.
3. For each merge with parents `p1` and `p2`:
   - finds the merge bases (`git merge-base --all p1 p2`);
   - asks git to merge the parents again
     (`git merge-tree --write-tree --allow-unrelated-histories p1 p2`),
     which gives a verdict, a tree and the conflicted paths;
   - asks once more with the `.gitattributes` of the first parent applied
     (`git --attr-source=p1 merge-tree ...`), and keeps that answer only if
     it differs;
   - diffs the first merge base against `p1`, against `p2` and against the
     merge commit (`git diff-tree -r --no-renames`), and from those three
     diffs works out which paths both sides changed and what the merge
     commit holds at each of them.

A pool of workers does step 3. Each worker keeps three git processes alive
for the whole run and talks to them over pipes (`cat-file --batch-check`,
`diff-tree --stdin`, `merge-tree --stdin`). Two processes are started per
merge: `merge-base`, which has no batch mode, and the merge with
attributes, because git fixes the attribute source when a process starts.
Results are written strictly in the order of step 1, whatever order the
workers finish in.

### Isolation

The extractor never runs git inside the repository it reads. It creates a
bare repository of its own, `work.git`, whose only link to the source is an
alternates file that lends it the source's objects. That has three effects:

- The trees and blobs that `merge-tree` writes land in `work.git`.
- No setting of the user, the machine or the source repository reaches the
  merge. The global, system and per-user attribute files are switched off
  and `work.git` has a fresh config. Two people with the same git version
  get the same corpus.
- A commit-graph for the history is written into `work.git`, which makes
  `merge-base` several times faster without touching the source (about four
  times on git.git).

One side effect is not avoidable. When a merge result already exists in a
pack of the source repository, git updates the modification time of that
pack file. No content changes, but if the source must stay untouched down to
its timestamps, extract from a private copy made with
`git clone --bare --no-hardlinks`. The Makefile always does.

## Corpus format

`merges.jsonl` is JSON Lines in UTF-8. Each line is one merge commit with
exactly two parents:

```json
{"repo":"git","merge":"<oid>","p1":"<oid>","p2":"<oid>","base":"<oid or null>","bases":1,
 "date":"2005-04-18T19:46:53Z","subject":"Merge branch ...","mainline":true,
 "git":{"clean":true,"conflict_files":["a.c"],"auto_tree":"<oid or null>","merge_tree":"<oid>","matches_auto":true},
 "ours":[{"path":"a.c","status":"M","base":"<oid or null>","side":"<oid or null>"}],
 "theirs":[{"path":"a.c","status":"M","base":"<oid or null>","side":"<oid or null>"}],
 "both":[{"path":"a.c","base":"<oid or null>","ours":"<oid or null>","theirs":"<oid or null>","result":"<oid or null>","git_conflict":true}]}
```

(The example is wrapped for reading. In the file a record is one line.)

| Field | Meaning |
| --- | --- |
| `repo` | The `--name` of the extraction. |
| `merge`, `p1`, `p2` | The merge commit and its first and second parent. |
| `base` | The first commit `git merge-base --all p1 p2` prints. `null` when the parents share no history. |
| `bases` | How many merge bases there are. 0 for unrelated histories, more than 1 for a criss-cross. |
| `date` | Committer date of the merge, ISO 8601, UTC. |
| `subject` | First paragraph of the commit message on one line (git's `%s`). |
| `mainline` | `true` when the merge is on the first-parent chain of the extracted revision. |
| `git.clean` | `true` when `git merge-tree --write-tree p1 p2` merges without conflict today. |
| `git.conflict_files` | The paths git reports as conflicted, sorted by byte value. Empty when clean. |
| `git.auto_tree` | The tree `merge-tree` wrote. For a conflicted merge its files contain conflict markers. `null` only when git could not finish the merge at all. |
| `git.merge_tree` | The tree of the real merge commit. |
| `git.matches_auto` | `clean` and `auto_tree == merge_tree`. `clean` without `matches_auto` means the maintainer changed something by hand in a merge that had no textual conflict. |
| `ours` | Every path that differs between `base` and `p1`. |
| `theirs` | Every path that differs between `base` and `p2`. |
| `both` | Every path that is in `ours` and in `theirs` and that the two parents left in different states. |

Entries of `ours` and `theirs`:

| Field | Meaning |
| --- | --- |
| `path` | Path from the root of the repository. |
| `status` | `A` added, `D` deleted, `M` content or mode changed, `T` kind changed (for example a file became a symbolic link). |
| `base`, `side` | Object id at the merge base and at the parent. `null` where the path does not exist. |

Entries of `both`:

| Field | Meaning |
| --- | --- |
| `path` | Path from the root of the repository. |
| `base`, `ours`, `theirs`, `result` | Object id at the merge base, at `p1`, at `p2` and in the real merge commit. `null` where there is no file. |
| `git_conflict` | `true` when the path is in `git.conflict_files`. |

Lists are in path order, sorted by byte value, which is the order git uses.
`ours`, `theirs`, `both` and `conflict_files` are always arrays, never
`null`.

### Fields beyond the minimum

Three kinds of field appear only when they carry information. A reader that
ignores unknown fields loses nothing it was promised.

- **Modes.** `base_mode` and `side_mode` in `ours` and `theirs`, and
  `base_mode`, `ours_mode`, `theirs_mode` and `result_mode` in `both`, are
  present when the entry exists and is not a regular file: `100755`
  (executable), `120000` (symbolic link) or `160000` (submodule). An absent
  mode next to a non-null id means `100644`.
- **`git.error`.** Present when `merge-tree` gave up on a pair of commits.
  Then `clean` is `false`, `auto_tree` is `null`, and the merge is counted
  as neither clean nor conflicted.
- **`git.attributes`.** Present when the `.gitattributes` files of the
  first parent change the outcome of the merge. See the next section.

There are no other optional fields.

### Two verdicts: without and with attributes

A repository can tell git how to merge certain files. A `.gitattributes`
line such as `CHANGELOG merge=union` makes git keep the lines of both sides
instead of reporting a conflict, and `*.lock -merge` makes git report a
conflict whenever both sides touched the file, without trying to merge the
text.

The fields `git.clean`, `git.conflict_files`, `git.auto_tree` and
`git.matches_auto` ignore those files. They answer the question this
experiment is about: did the two sides collide in the text? A changelog that
both sides appended to did collide, whatever git was told to do about it.

`git merge` in a checkout does read them. So the extractor runs each merge a
second time with the attributes of the first parent, the commit a person
would have had checked out. When the verdict, the tree or the conflicted
paths differ, the record gains a block inside `git`:

```json
"git":{"clean":false,"conflict_files":["doc/notes.rst"],"auto_tree":"<oid>","merge_tree":"<oid>","matches_auto":false,
       "attributes":{"clean":true,"conflict_files":[],"auto_tree":"<oid>","matches_auto":true}}
```

The four fields mean what they mean one level up, and `attributes.error`
plays the part of `git.error`. No block means the two merges agree in
all three respects, which is the case for almost every merge. To ask "what
would `git merge` have done on the maintainer's machine", read
`git.attributes` when it is there and `git` otherwise.

Only attributes that are committed in the repository count. Merge drivers
that someone configured on their own machine (`merge=<name>` with a matching
`merge.<name>.driver` setting) are not available, and git falls back to the
ordinary text merge for them.

### Details worth knowing before counting

- **Rename detection.** The merge itself runs with git's defaults, so it
  follows renames. The `ours`, `theirs` and `both` lists do not: a rename is
  a delete of the old path and an add of the new one. If one side renames a
  file and the other edits it, the old path is in `both` with `theirs` and
  `result` `null`, and git still merges cleanly.
- **Same change on both sides.** A path that both parents changed in the
  same way (the same edit, the same new file, both deleting it) is in
  `ours` and `theirs` but not in `both`.
- **Mode-only changes.** If one side only flips the executable bit and the
  other edits the text, the path is in `both`, and one of the ids equals
  `base`. Compare ids to tell content changes from mode changes.
- **Submodules.** For entries with mode `160000` the ids are commit ids in
  the submodule, not blobs. They cannot be read from this repository.
- **Several merge bases.** The lists are relative to the first base only.
  The merge verdict is not: git builds a virtual ancestor from all of them,
  as `git merge` does.
- **No merge base.** `base` is `null` and every file of each parent counts
  as added.
- **`result` when the path is gone.** `result` is `null` when the merge
  commit has no file at that path, including when the path became a
  directory.
- **Paths that are not UTF-8.** Git paths are bytes. Bytes that are not
  valid UTF-8 are replaced with U+FFFD. The ids still identify the content.
  The summary counts such paths as `lossy_paths`.
- **Reading `auto_tree`.** With `--keep-work` the trees stay in `work.git`:
  `git --git-dir=corpus/<repo>/work.git diff <auto_tree> <merge_tree>` shows
  what the maintainer changed by hand.

### What the verdict is and is not

`git.clean` answers one question: would `git merge-tree`, in the git version
named in the summary, with default options, merge these two commits without
conflict? It is not a record of what happened on the day of the merge.

- The maintainer may have used another strategy or options (`-s subtree`,
  `-X ours`, an older merge algorithm) or `rerere`.
- `.gitattributes` files are not applied to this verdict. A file that
  `merge=union` would join silently is reported as conflicted. The
  `git.attributes` block described above holds the other answer.
- A merge made with the merge button of a hosting service need not follow
  the attributes either, so even `git.attributes` is what git does, not
  proof of what the service did.
- Merge results can change between git releases. Compare corpora only when
  `git_version` matches.

## Summary file

`summary.json` sits next to the corpus:

| Field | Meaning |
| --- | --- |
| `repo`, `source`, `rev`, `head` | Name, source git directory, revision asked for and the commit it resolved to. |
| `limit` | Value of `--limit`. 0 for a full corpus. |
| `counts.merges_total` | Merge commits reachable from `head`, with any number of parents. |
| `counts.octopus_skipped` | Those with three or more parents. Not in the corpus. |
| `counts.records` | Lines in `merges.jsonl`. |
| `counts.mainline` | Records on the first-parent chain. |
| `counts.no_base`, `counts.multi_base` | Records with no merge base, and with more than one. |
| `counts.git_clean`, `counts.git_conflicted`, `counts.merge_tree_failed` | Records by git's verdict. The three add up to `records`. |
| `counts.clean_hand_edited` | Clean records where `matches_auto` is `false`. |
| `counts.with_both_changed` | Records with a non-empty `both`. |
| `counts.lossy_paths` | Path strings that contain U+FFFD. |
| `counts.with_attributes.differ` | Records that carry a `git.attributes` block. |
| `counts.with_attributes.git_clean`, `.git_conflicted`, `.merge_tree_failed`, `.clean_hand_edited` | The same four counts for the merge with attributes applied. |
| `extracted_at` | When the run finished, UTC. |
| `command` | The exact command line. |
| `extractor` | Commit of this repository the extractor was built from. |
| `git_version` | Output of `git version`. |
| `workers`, `wall_seconds`, `resumed_records` | How the run went. After a resume, `wall_seconds` covers only the last run. |
| `corpus_bytes`, `corpus_sha256` | Size and SHA-256 of `merges.jsonl`. |

## Checking a corpus

`corpus verify` recomputes records with different git commands from the ones
the extractor uses and reports every field that disagrees:

```sh
./corpus verify --repo numpy.git --corpus out/numpy/merges.jsonl             # a sample
./corpus verify --repo numpy.git --corpus out/numpy/merges.jsonl --sample 50 # a larger one
./corpus verify --repo numpy.git --corpus out/numpy/merges.jsonl --all       # every record
```

| Extractor | Verifier |
| --- | --- |
| `git log` for commits, dates and subjects | Reads the raw commit object (`git cat-file commit`) |
| `git diff-tree --stdin`, one long-lived process | `git ls-tree -r` of each of the four trees, compared in Go |
| `git merge-tree --stdin`, one long-lived process | One `git merge-tree` process per merge |
| Stores `git.attributes` when the second merge differs | Runs both merges again and expects the block exactly when they differ |
| `git rev-list --first-parent --merges` | `git log --first-parent` |
| Order from `git log --topo-order --reverse` | Order from `git rev-list --topo-order --reverse` |

It also checks that the corpus lists the right commits in the right order.
The sample is not random. It takes `--sample` records (20 by default),
evenly spaced from oldest to newest, from each of these classes: all
records, conflicted, clean but hand-edited, several merge bases, no merge
base, off the mainline, failed, and changed by attributes. Conflicted and
hand-edited merges are rare, and they are where a mistake would hide.

The merge with attributes is the one part the verifier cannot compute in a
different way: `--attr-source` is the only way to apply attributes without
a working tree. The test suite covers that gap with real merges, as
described next.

The test suite goes one step further on a synthetic repository that it
builds in a temporary directory. That history has 23 two-parent merges and
one octopus merge: a clean merge, a conflict resolved by hand, a clean merge
edited by hand before the commit, a criss-cross with two merge bases,
add/add, delete/modify in both directions, unrelated histories, a merge that
is not on the mainline, a merge that could have been a fast-forward, mode
and type changes, a conflicted path with a newline in its name, a submodule
pointer, a rename against an edit, identical changes on both sides, a binary
conflict, a merge where only two of three shared files conflict, a file
marked `merge=union`, a file marked `-merge`, and a file that only the
second parent marks. Every field of every record is compared with one-shot
git commands (`rev-parse`, `merge-base`, `diff --name-status`, `ls-tree`)
and with two real `git merge` runs in a scratch clone: one with attributes
overridden, which must agree with the plain verdict, and one as a person
would run it, which must agree with the verdict with attributes.

## Code layout

```
corpus/
  main.go              the command line
  internal/gitx/       git subprocesses: the workspace and the batch processes
  internal/record/     the record type, which is the file format
  internal/extract/    history walk, per-merge work, ordered output, resume, summary
  internal/verify/     the independent check
  internal/testrepo/   builder for the synthetic test history
Makefile               clone, extract and verify the repositories of the experiment
```

The extractor uses only the Go standard library and the `git` program. It
needs git 2.43 or later: `merge-tree --stdin` arrived in 2.39,
`--attr-source` in 2.41, and 2.43 fixed a crash of `merge-tree` when it is
given `--attr-source`. Only git 2.54 has been tested.
