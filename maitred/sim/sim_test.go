package sim

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/KarthikSubramanian07/Dibs/maitred/api"
	"github.com/KarthikSubramanian07/Dibs/maitred/core"
	"github.com/KarthikSubramanian07/Dibs/maitred/entity"
	"github.com/KarthikSubramanian07/Dibs/maitred/events"
	"github.com/KarthikSubramanian07/Dibs/maitred/internal/audit"
	"github.com/KarthikSubramanian07/Dibs/maitred/internal/testrepo"
	"github.com/KarthikSubramanian07/Dibs/maitred/internal/testrig"
	"github.com/KarthikSubramanian07/Dibs/maitred/receipt"
)

// The world is three files of four functions each. Every function calls the
// one before it, so the coupling graph is one long chain.
var fileNames = []string{"a", "b", "c"}

const perFile = 4

func worldFiles() map[string]string {
	files := map[string]string{}
	prev := fmt.Sprintf("%s%d", fileNames[len(fileNames)-1], perFile)
	for _, f := range fileNames {
		var b strings.Builder
		fmt.Fprintf(&b, "# %s: gap 0 v0\n", f)
		for i := 1; i <= perFile; i++ {
			name := fmt.Sprintf("%s%d", f, i)
			// The lines between two functions keep their edits far
			// enough apart for a line merge.
			fmt.Fprintf(&b, "\nfunc %s() {\n  call %s()\n  return 0\n}\n\n# %s: gap %d v0\n", name, prev, f, i)
			prev = name
		}
		files[f+".toy"] = b.String()
	}
	return files
}

func fnID(file string, i int) string { return fmt.Sprintf("%s.toy#fn:%s%d", file, file, i) }

// setReturn rewrites the return line of one function.
func setReturn(content, fn, value string) string {
	head := "func " + fn + "() {\n"
	at := strings.Index(content, head)
	if at < 0 {
		panic("no function " + fn)
	}
	start := at + strings.Index(content[at:], "  return ")
	end := start + strings.Index(content[start:], "\n")
	return content[:start] + "  return " + value + content[end:]
}

// setGap rewrites one comment line between functions, which is text of the
// whole-file entity.
func setGap(content, file string, n int, value string) string {
	head := fmt.Sprintf("# %s: gap %d ", file, n)
	start := strings.Index(content, head)
	if start < 0 {
		panic("no gap " + head)
	}
	end := start + strings.Index(content[start:], "\n")
	return content[:start] + head + value + content[end:]
}

// world is one simulated run: the server and everything the agents share.
type world struct {
	t     *testing.T
	rig   *testrig.Rig
	url   string
	start string // the trunk before the run
	// patience is the long poll a waiting agent asks for. It is zero when
	// one thread plays all agents, because nobody else could end the wait.
	patience time.Duration

	mu       sync.Mutex
	problems []string
}

func newWorld(t *testing.T) *world {
	t.Helper()
	rig := testrig.New(t, worldFiles(), nil)
	// Agents commit while the pass merges. Keep Git from starting a
	// repack in the middle of that.
	rig.Repo.Git("config", "gc.auto", "0")
	handler := api.New(rig.Coord, api.Options{Events: rig.Log})
	server := httptest.NewServer(handler)
	t.Cleanup(func() {
		handler.Close()
		server.Close()
	})
	return &world{t: t, rig: rig, url: server.URL, start: rig.Repo.Trunk()}
}

// problem records something that must not happen in any run.
func (w *world) problem(format string, args ...any) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.problems = append(w.problems, fmt.Sprintf(format, args...))
}

// agent is one scripted participant. It keeps its own idea of what it holds,
// which goes stale when it sleeps through its lease, the way a real agent's
// does.
type agent struct {
	w     *world
	name  string
	rng   *rand.Rand
	wt    *testrepo.Worktree
	token string

	held   map[string]bool
	wants  []string // a queued request
	dirty  bool     // the work tree has edits that have not landed
	base   string   // the trunk commit the work tree was last put on
	asleep time.Time
	spent  receipt.Cost
	edits  int
}

func newAgent(w *world, name string, seed uint64, n int) *agent {
	return &agent{
		w: w, name: name, rng: rand.New(rand.NewPCG(seed, uint64(n)+1)),
		wt: w.rig.Repo.Worktree(name), held: map[string]bool{}, base: w.start,
	}
}

func (a *agent) call(method, path string, body any) testrig.Answer {
	ans, err := testrig.Call(method, a.w.url+path, a.token, body)
	if err != nil {
		a.w.problem("%s: %s %s: %v", a.name, method, path, err)
		return ans
	}
	if ans.Status >= 500 || ans.Status == 401 || ans.Status == 403 || ans.Status == 404 || ans.Status == 405 {
		a.w.problem("%s: %s %s answered %d: %s", a.name, method, path, ans.Status, ans.Raw)
	}
	return ans
}

func (a *agent) heldList() []string {
	ids := make([]string, 0, len(a.held))
	for id := range a.held {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

func (a *agent) randomEntity() string {
	return fnID(fileNames[a.rng.IntN(len(fileNames))], 1+a.rng.IntN(perFile))
}

// step is one turn of the agent.
func (a *agent) step() {
	if a.w.rig.Clock.Now().Before(a.asleep) {
		return
	}
	if a.token == "" {
		a.join()
		return
	}
	switch r := a.rng.IntN(100); {
	case r < 3:
		// Crash: say nothing for a while. Longer than a lease, about
		// half of the time.
		a.asleep = a.w.rig.Clock.Now().Add(time.Duration(40+a.rng.IntN(220)) * time.Second)
	case r < 5:
		a.leave()
	case r < 9:
		a.reportCost()
	case r < 13 && len(a.held) > 0:
		a.release()
	case a.wants != nil:
		a.poll(r < 20)
	case a.dirty && r < 60:
		a.land()
	case len(a.held) > 0 && r < 85:
		a.edit()
	default:
		a.claim()
	}
}

func (a *agent) join() {
	ans := a.call("POST", "/v1/agents", map[string]any{"name": a.name, "model": "scripted"})
	if ans.Status != 200 {
		a.w.problem("%s could not join: %d %s", a.name, ans.Status, ans.Raw)
		return
	}
	a.token, _ = ans.Body["token"].(string)
}

func (a *agent) leave() {
	if ans := a.call("DELETE", "/v1/agents/"+a.name, nil); ans.Status != 200 {
		a.w.problem("%s could not leave: %d %s", a.name, ans.Status, ans.Raw)
		return
	}
	// The work tree keeps its edits. If the agent comes back and lands
	// them, the pass has to notice that the claims are gone.
	a.token, a.held, a.wants = "", map[string]bool{}, nil
}

func (a *agent) reportCost() {
	a.spent.InputTokens += uint64(a.rng.IntN(5000))
	a.spent.OutputTokens += uint64(a.rng.IntN(800))
	a.spent.MicroUSD += uint64(a.rng.IntN(30000))
	a.spent.WallMS += uint64(a.rng.IntN(60000))
	if ans := a.call("POST", "/v1/cost", a.spent); ans.Status != 200 {
		a.w.problem("%s: cost report refused: %d %s", a.name, ans.Status, ans.Raw)
	}
}

func (a *agent) release() {
	ids := a.heldList()
	id := ids[a.rng.IntN(len(ids))]
	ans := a.call("DELETE", "/v1/claims", map[string]any{"entities": []string{id}})
	if ans.Status != 200 {
		a.w.problem("%s: release refused: %d %s", a.name, ans.Status, ans.Raw)
		return
	}
	delete(a.held, id)
}

func (a *agent) claim() {
	var ids []string
	switch k := a.rng.IntN(10); {
	case k < 7:
		ids = []string{a.randomEntity()}
	case k < 9:
		ids = []string{a.randomEntity(), a.randomEntity()}
	default:
		ids = []string{entity.File(fileNames[a.rng.IntN(len(fileNames))] + ".toy")}
	}
	wait := a.rng.IntN(2) == 0
	ans := a.request(ids, wait)
	if ans.Status == 409 && a.rng.IntN(2) == 0 {
		// Take the server's advice and work somewhere else.
		if suggestions, _ := ans.Error()["suggestions"].([]any); len(suggestions) > 0 {
			a.request([]string{suggestions[0].(string)}, false)
		}
	}
}

// request asks for dibs and updates what the agent believes.
func (a *agent) request(ids []string, wait bool) testrig.Answer {
	body := map[string]any{"entities": ids, "intent": "change " + strings.Join(ids, " and "), "wait": wait}
	if wait && a.w.patience > 0 {
		body["wait_ms"] = a.w.patience.Milliseconds()
	}
	ans := a.call("POST", "/v1/claims", body)
	switch ans.Status {
	case 200:
		for _, id := range ids {
			a.held[id] = true
		}
		a.wants = nil
		a.confirm(ids)
		// The grant names the trunk. A careful agent moves its work
		// tree there before it edits. A careless one does not, and
		// finds out at the pass.
		if trunk, _ := ans.Body["trunk"].(string); trunk != a.base && !a.dirty && a.rng.IntN(100) < 65 {
			a.wt.Reset()
			a.base = trunk
		}
	case 202:
		a.wants = ids
	case 409:
	default:
		a.w.problem("%s: claim answered %d: %s", a.name, ans.Status, ans.Raw)
	}
	return ans
}

// confirm checks a grant against the table: the server said yes, so asking
// who holds each entity must name this agent. Only the one-thread run can
// ask, because there nothing happens between the two requests.
func (a *agent) confirm(ids []string) {
	if a.w.patience > 0 {
		return
	}
	for _, id := range ids {
		ans := a.call("GET", "/v1/who?entity="+url.QueryEscape(id), nil)
		holder, _ := ans.Body["holder"].(map[string]any)
		if ans.Status != 200 || holder["agent"] != a.name {
			a.w.problem("%s was granted %s, but the table says the holder is %v", a.name, id, holder["agent"])
		}
	}
}

// poll asks again for a queued request, or gives it up.
func (a *agent) poll(giveUp bool) {
	if giveUp {
		a.call("DELETE", "/v1/claims", map[string]any{"entities": a.wants})
		for _, id := range a.wants {
			delete(a.held, id)
		}
		a.wants = nil
		return
	}
	a.request(a.wants, true)
}

func (a *agent) edit() {
	// Mostly the agent edits what it believes it holds. Sometimes it
	// wanders off, which the edit hook has to catch.
	target := a.randomEntity()
	if ids := a.heldList(); len(ids) > 0 && a.rng.IntN(100) < 85 {
		target = ids[a.rng.IntN(len(ids))]
	}
	path := entity.Path(target)
	file := strings.TrimSuffix(path, ".toy")
	gap := -1
	if entity.IsFile(target) {
		// A claim on the file covers its functions and the text between.
		if a.rng.IntN(2) == 0 {
			gap = a.rng.IntN(perFile + 1)
		} else {
			target = fnID(file, 1+a.rng.IntN(perFile))
		}
	}

	ans := a.call("POST", "/v1/edits", map[string]any{"path": path, "entity": target, "added": 1, "removed": 1})
	switch ans.Status {
	case 200:
	case 409:
		// The lease ran out while the agent slept, or the entity was
		// never its own. Most agents stop here. Some edit anyway.
		delete(a.held, target)
		if a.rng.IntN(100) >= 35 {
			return
		}
	default:
		a.w.problem("%s: edit answered %d: %s", a.name, ans.Status, ans.Raw)
		return
	}

	a.edits++
	value := a.name + "_" + strconv.Itoa(a.edits)
	if a.rng.IntN(100) < 7 {
		value = "BROKEN"
	}
	content := a.wt.Read(path)
	if gap >= 0 {
		content = setGap(content, file, gap, value)
	} else {
		_, _, name, _ := entity.Parse(target)
		content = setReturn(content, name, value)
	}
	a.wt.Write(path, content)
	a.dirty = true
}

func (a *agent) land() {
	commit := a.wt.Commit("Work by " + a.name)
	keep := a.rng.IntN(5) == 0
	ans := a.call("POST", "/v1/lands", map[string]any{"commit": commit, "keep": keep})
	switch {
	case ans.Status == 200:
		if !keep {
			a.held, a.wants = map[string]bool{}, nil
		}
		a.base, _ = ans.Body["trunk"].(string)
	case ans.Status == 422:
		e := ans.Error()
		switch e["reason"] {
		case "unclaimed":
			list, _ := e["entities"].([]any)
			for _, raw := range list {
				id, _ := raw.(map[string]any)["id"].(string)
				delete(a.held, id)
			}
		case "stale", "check_failed":
		default:
			// A merge conflict after the claims and freshness steps
			// passed is a bug in the protocol or in the pass.
			a.w.problem("%s: landing rejected with %v: %s", a.name, e["reason"], ans.Raw)
		}
		a.base = a.w.rig.Repo.Trunk()
	default:
		a.w.problem("%s: land answered %d: %s", a.name, ans.Status, ans.Raw)
		a.base = a.w.rig.Repo.Trunk()
	}
	// Either way the agent starts its next piece of work from the trunk.
	// Work that was turned down is thrown away.
	a.wt.Reset()
	a.dirty = false
}

// quiesce stops everything and lets the leases run out. A waiting request
// that is granted when another claim expires starts a lease of its own, so
// it can take more than one round.
func (w *world) quiesce() {
	w.t.Helper()
	for round := 0; round < 4; round++ {
		w.rig.Clock.Advance(testrig.Lease + time.Second)
		w.rig.Coord.Sweep()
		if m := w.rig.Coord.Map(""); len(m.Holders) == 0 && len(m.Queue) == 0 {
			return
		}
	}
	m := w.rig.Coord.Map("")
	w.t.Fatalf("claims are left after every agent stopped and four leases passed: %v, queue %v", m.Holders, m.Queue)
}

// verify checks the run from the outside: the event log against the safety
// properties, and the trunk against the ledger.
func (w *world) verify(opts audit.Options) audit.Report {
	w.t.Helper()
	for _, p := range w.problems {
		w.t.Error(p)
	}
	if err := w.rig.Log.Err(); err != nil {
		w.t.Errorf("event log: %v", err)
	}

	opts.Complete = true
	report := audit.Check(w.rig.Events(w.t, 0), opts)
	for _, v := range report.Violations {
		w.t.Error(v)
	}
	if n := report.Reasons["merge_conflict"]; n != 0 {
		w.t.Errorf("%d landings were rejected with a merge conflict", n)
	}

	// The ledger verifies, and it has one receipt for every landing.
	key := w.rig.Ledger.Signer().PublicKey()
	recs, err := receipt.VerifyChain(w.rig.Coord.Receipts(0), key)
	if err != nil {
		w.t.Fatalf("ledger: %v", err)
	}
	if len(recs) != report.Types[events.LandLanded] {
		w.t.Fatalf("%d receipts for %d landings", len(recs), report.Types[events.LandLanded])
	}

	// The first-parent line of the trunk is exactly the receipts, in order.
	var commits []string
	if out := w.rig.Repo.Git("rev-list", "--first-parent", "--reverse", w.start+"..refs/heads/main"); out != "" {
		commits = strings.Split(out, "\n")
	}
	at := w.start
	fake := core.NewFake(core.GitSource{Repo: w.rig.Repo.Dir})
	for i, rec := range recs {
		if i >= len(commits) || commits[i] != rec.TrunkAfter || rec.TrunkBefore != at {
			w.t.Fatalf("receipt %d goes from %s to %s, which is not step %d of the trunk %v", rec.Seq, rec.TrunkBefore, rec.TrunkAfter, i, commits)
		}
		at = rec.TrunkAfter

		// Claimed, on the real tree: what this commit changed on the
		// trunk is exactly what its receipt lists, and the audit has
		// shown that the agent held all of that.
		changed, err := fake.Footprint(context.Background(), rec.TrunkBefore, rec.TrunkAfter)
		if err != nil {
			w.t.Fatal(err)
		}
		var got, want []string
		for _, c := range changed {
			got = append(got, c.ID+" "+c.Change)
		}
		for _, e := range rec.Entities {
			want = append(want, e.ID+" "+e.Change)
		}
		sort.Strings(want)
		if !reflect.DeepEqual(got, want) {
			w.t.Errorf("receipt %d lists %v, but the trunk commit changed %v", rec.Seq, want, got)
		}
		if !rec.Check.Passed || rec.Check.Cmd != testrepo.Check {
			w.t.Errorf("receipt %d: check %+v", rec.Seq, rec.Check)
		}
	}
	if len(commits) != len(recs) {
		w.t.Fatalf("the trunk has %d commits and the ledger %d receipts", len(commits), len(recs))
	}

	// Green, on the real tree: no trunk commit contains what the check
	// rejects. git grep exits with 1 when it finds nothing.
	if len(commits) > 0 {
		args := append([]string{"-C", w.rig.Repo.Dir, "grep", "-l", "BROKEN"}, commits...)
		out, err := exec.Command("git", append(args, "--", "*.toy")...).CombinedOutput()
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 1 {
			w.t.Errorf("trunk commits contain what the check rejects (git grep: %v):\n%s", err, out)
		}
	}
	return report
}

func intFromEnv(t *testing.T, name string, fallback int) int {
	t.Helper()
	text := os.Getenv(name)
	if text == "" {
		return fallback
	}
	n, err := strconv.Atoi(text)
	if err != nil || n < 1 {
		t.Fatalf("%s=%q is not a positive number", name, text)
	}
	return n
}

// runSequential plays the agents from one thread: each step moves the clock
// a little and gives one agent a turn. With the manual clock that makes the
// whole run, event log included, a function of the seed. It returns the
// event log as written before the leases were left to run out.
func runSequential(t *testing.T, seed uint64, agents, steps int) (*world, [][]byte) {
	t.Helper()
	w := newWorld(t)
	rng := rand.New(rand.NewPCG(seed, 0))
	team := make([]*agent, agents)
	for i := range team {
		team[i] = newAgent(w, fmt.Sprintf("agent-%d", i+1), seed, i)
	}
	for i := 0; i < steps; i++ {
		w.rig.Clock.Advance(time.Duration(rng.IntN(10_000)) * time.Millisecond)
		// The daemon's sweeper would have run by now.
		w.rig.Coord.Sweep()
		team[rng.IntN(len(team))].step()
	}
	recs, err := w.rig.Log.Since(0, 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	lines := make([][]byte, len(recs))
	for i, rec := range recs {
		lines[i] = rec.JSON
	}
	w.quiesce()
	return w, lines
}

// TestSimulation is the deterministic run. It asserts the safety properties
// and also that the run was eventful: a clean audit of a log in which
// nothing was ever contested would prove little.
func TestSimulation(t *testing.T) {
	seed := uint64(intFromEnv(t, "MAITRED_SIM_SEED", 7))
	steps := intFromEnv(t, "MAITRED_SIM_STEPS", 240)
	if testing.Short() {
		steps = min(steps, 90)
	}
	w, lines := runSequential(t, seed, 5, steps)
	report := w.verify(audit.Options{})
	t.Logf("seed %d, %d steps: %d events, %d landings, rejections %v, %d grants (%d from the queue), %d denied, %d expired, %d edits, %d blocked",
		seed, steps, len(lines), report.Types[events.LandLanded], report.Reasons,
		report.Types[events.ClaimGranted], report.FromQueue, report.Types[events.ClaimDenied],
		report.Types[events.ClaimExpired], report.Types[events.Edit], report.Types[events.EditBlocked])

	if os.Getenv("MAITRED_SIM_SEED") == "" && os.Getenv("MAITRED_SIM_STEPS") == "" && !testing.Short() {
		// With the default seed the run is known to reach every branch
		// of the protocol. The numbers are floors, not a snapshot.
		for typ, floor := range map[string]int{
			events.ClaimGranted: 20, events.ClaimDenied: 3, events.ClaimQueued: 3,
			events.ClaimReleased: 5, events.ClaimExpired: 2, events.ClaimHeadsUp: 1,
			events.Edit: 10, events.EditBlocked: 2, events.LandLanded: 8,
			events.AgentLeave: 1, events.CostSample: 1,
		} {
			if got := report.Types[typ]; got < floor {
				t.Errorf("only %d %s events, want at least %d", got, typ, floor)
			}
		}
		for _, reason := range []string{"unclaimed", "stale", "check_failed"} {
			if report.Reasons[reason] == 0 {
				t.Errorf("no landing was rejected as %s", reason)
			}
		}
		if report.FromQueue == 0 {
			t.Error("no queued request was ever granted")
		}
	}

	// The same seed gives the same run. A shorter run with that seed is
	// a prefix of the longer one, byte for byte.
	t.Run("deterministic", func(t *testing.T) {
		_, again := runSequential(t, seed, 5, steps/3)
		if len(again) == 0 || len(again) > len(lines) {
			t.Fatalf("the shorter run wrote %d events and the longer one %d", len(again), len(lines))
		}
		for i := range again {
			if !bytes.Equal(again[i], lines[i]) {
				t.Fatalf("event %d differs between two runs with seed %d:\n%s\n%s", i+1, seed, lines[i], again[i])
			}
		}
		_, other := runSequential(t, seed+1, 5, 40)
		same := len(other) <= len(lines)
		for i := 0; same && i < len(other); i++ {
			same = bytes.Equal(other[i], lines[i])
		}
		if same {
			t.Fatal("another seed gave the same run")
		}
	})
}

// TestSimulationConcurrent runs every agent in its own goroutine, so that
// requests really overlap: claims race for the table, landings line up at
// the pass, long polls wait while others release. The interleaving is up to
// the scheduler, so this run is not reproducible. The properties must hold
// for whatever interleaving happens, and the race detector watches.
func TestSimulationConcurrent(t *testing.T) {
	seed := uint64(intFromEnv(t, "MAITRED_SIM_SEED", 11))
	steps := intFromEnv(t, "MAITRED_SIM_STEPS", 240) / 6
	if testing.Short() {
		steps = min(steps, 15)
	}
	const agents = 4
	w := newWorld(t)
	w.patience = 20 * time.Millisecond

	team := make([]*agent, agents)
	for i := range team {
		team[i] = newAgent(w, fmt.Sprintf("agent-%d", i+1), seed, i)
	}
	var wg sync.WaitGroup
	for _, a := range team {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < steps; i++ {
				// Time passes for everybody whenever anybody acts.
				w.rig.Clock.Advance(time.Duration(a.rng.IntN(4000)) * time.Millisecond)
				a.step()
			}
		}()
	}
	wg.Wait()
	w.quiesce()

	// An event is stamped after the claim table has decided, and the other
	// goroutines move the clock in between. So the stamps cannot show
	// whether a lease ran its full length, and that one check is off here.
	// The sequential run makes it exactly.
	report := w.verify(audit.Options{Slack: testrig.Lease})
	t.Logf("seed %d, %d agents, %d steps each: %d landings, rejections %v, %d grants (%d from the queue), %d denied, %d expired",
		seed, agents, steps, report.Types[events.LandLanded], report.Reasons,
		report.Types[events.ClaimGranted], report.FromQueue, report.Types[events.ClaimDenied], report.Types[events.ClaimExpired])
	if report.Types[events.ClaimGranted] == 0 || report.Types[events.LandSubmitted] == 0 {
		t.Errorf("the run was idle: %v", report.Types)
	}
}
