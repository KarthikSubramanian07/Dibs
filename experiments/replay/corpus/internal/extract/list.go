package extract

import (
	"bytes"
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/gitx"
	"github.com/KarthikSubramanian07/Dibs/experiments/replay/corpus/internal/record"
)

// Merge is a merge commit as the history walk reports it.
type Merge struct {
	OID     string
	Parents []string
	Tree    string
	Date    string
	Subject string
}

// listMerges returns every merge commit reachable from tip, parents before
// children. Git's topological order depends only on the commits themselves,
// so the same tip always gives the same list.
func listMerges(ctx context.Context, ws *gitx.Workspace, tip string) ([]Merge, error) {
	// The unit separator keeps fields apart and NUL keeps commits apart.
	// Ids and numbers contain neither. The subject comes last, so a
	// separator inside a subject stays part of the subject.
	out, err := ws.Output(ctx, "log", "--merges", "--topo-order", "--reverse", "-z",
		"--encoding=UTF-8", "--format=%H%x1f%P%x1f%T%x1f%ct%x1f%s", "--end-of-options", tip)
	if err != nil {
		return nil, err
	}
	var merges []Merge
	for _, entry := range bytes.Split(out, []byte{0}) {
		if len(entry) == 0 {
			continue
		}
		f := strings.SplitN(string(entry), "\x1f", 5)
		if len(f) != 5 {
			return nil, fmt.Errorf("unexpected git log entry %q", entry)
		}
		seconds, err := strconv.ParseInt(f[3], 10, 64)
		if err != nil {
			return nil, fmt.Errorf("commit %s: bad committer time %q", f[0], f[3])
		}
		merges = append(merges, Merge{
			OID:     f[0],
			Parents: strings.Fields(f[1]),
			Tree:    f[2],
			Date:    time.Unix(seconds, 0).UTC().Format(record.DateLayout),
			Subject: strings.ToValidUTF8(f[4], "�"),
		})
	}
	return merges, nil
}

// listMainline returns the merge commits on the first-parent chain of tip.
func listMainline(ctx context.Context, ws *gitx.Workspace, tip string) (map[string]bool, error) {
	out, err := ws.Output(ctx, "rev-list", "--first-parent", "--merges", "--end-of-options", tip)
	if err != nil {
		return nil, err
	}
	mainline := make(map[string]bool)
	for _, oid := range strings.Fields(string(out)) {
		mainline[oid] = true
	}
	return mainline, nil
}
