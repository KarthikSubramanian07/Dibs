-------------------------------- MODULE Dibs --------------------------------
(***************************************************************************)
(* A model of the Dibs claim and landing protocol (docs/PROTOCOL.md,       *)
(* sections 4 and 5).                                                      *)
(*                                                                         *)
(* Agents work in parallel on a shared trunk.  Before changing an entity   *)
(* (a function, a type, ...) an agent calls dibs on it.  Work reaches the  *)
(* trunk only through the pass, which handles one landing at a time in     *)
(* five steps: claims, freshness, merge, check, advance.                   *)
(*                                                                         *)
(* The model abstracts the content of an entity to a version number.       *)
(* Every landing that touches an entity gives it the next number.  That is *)
(* enough to ask the questions the protocol makes promises about: who held *)
(* what, who overwrote which version, and did the check pass first.        *)
(*                                                                         *)
(* README.md in this directory explains the model in plain words.  The     *)
(* files in models/ are the configurations TLC checks, run.sh runs them    *)
(* all, and RESULTS.md records what TLC reported.                          *)
(***************************************************************************)
EXTENDS Naturals, FiniteSets, TLC

CONSTANTS
    Agents,       \* the agents working in parallel
    Entities,     \* the units of ownership
    Nobody,       \* a value that is not an agent; marks the pass as empty
    MaxLandings,  \* model bound: how many times the trunk may advance
    EditHook,     \* TRUE: the edit hook blocks edits to entities not held
    Faults        \* bugs injected on purpose; {} is the protocol as written

(***************************************************************************)
(* Each fault removes one safeguard.  The configurations named Broken_*    *)
(* turn on one fault each and expect the model checker to find the damage. *)
(*                                                                         *)
(*   double_grant    a claim is granted without looking at other holders   *)
(*   skip_claims     the pass skips step 1                                 *)
(*   skip_freshness  the pass skips step 2                                 *)
(*   skip_check      the pass advances the trunk even if the check failed  *)
(*   unpinned_lease  a lease may run out while its holder's landing is     *)
(*                   still inside the pass                                 *)
(*   sloppy_sync     sync moves the base forward but keeps edits that were *)
(*                   written against the old text                          *)
(***************************************************************************)
KnownFaults ==
    {"double_grant", "skip_claims", "skip_freshness", "skip_check",
     "unpinned_lease", "sloppy_sync"}

ASSUME
    /\ IsFiniteSet(Agents)
    /\ IsFiniteSet(Entities)
    /\ Nobody \notin Agents
    /\ MaxLandings \in Nat
    /\ EditHook \in BOOLEAN
    /\ Faults \subseteq KnownFaults

VARIABLES
    trunk,   \* trunk[e]: the version of entity e on the trunk
    claims,  \* claims[a]: the entities agent a holds dibs on
    base,    \* base[a][e]: the version of e that a's worktree started from
    work,    \* work[a]: a's local edits, see below
    alive,   \* alive[a]: FALSE once a has crashed
    pass,    \* the landing inside the pass, or Idle
    ledger   \* history variable: one receipt per landing

(***************************************************************************)
(* work[a] is a function whose domain is the set of entities a has edited  *)
(* and not yet landed.  It maps each of them to the version the edit was   *)
(* written against.  The domain is a's footprint.                          *)
(*                                                                         *)
(* claims and trunk belong to the coordinator.  base and work belong to    *)
(* the agent's worktree; the coordinator only sees them through the commit *)
(* the agent submits.  ledger is not part of the system.  It records what  *)
(* happened so that the safety properties can be stated as invariants.     *)
(***************************************************************************)
vars == <<trunk, claims, base, work, alive, pass, ledger>>

Versions == 0..MaxLandings
Phases == {"idle", "claims", "freshness", "merge", "check", "advance"}

Idle == [agent |-> Nobody, phase |-> "idle", green |-> FALSE]
NoWork == [e \in {} |-> 0]

Has(fault) == fault \in Faults

Footprint(a) == DOMAIN work[a]

HeldByOther(a, e) == \E b \in Agents \ {a} : e \in claims[b]

(***************************************************************************)
(* An agent can act when it is alive and is not waiting for the pass.  The *)
(* land request blocks until the pass answers, so an agent with a landing  *)
(* in flight does nothing else.  It can still crash.                       *)
(***************************************************************************)
Free(a) == alive[a] /\ pass.agent # a

(***************************************************************************)
(* MaxLandings keeps the state space finite.  Once the trunk has advanced  *)
(* that many times, agents start nothing new.  Claims can still be         *)
(* released or expire, agents can still crash, and a landing already       *)
(* inside the pass still finishes.                                         *)
(***************************************************************************)
Open == Cardinality(ledger) < MaxLandings

-----------------------------------------------------------------------------
(* The initial state: an untouched trunk and every agent in sync with it.  *)

Init ==
    /\ trunk = [e \in Entities |-> 0]
    /\ claims = [a \in Agents |-> {}]
    /\ base = [a \in Agents |-> [e \in Entities |-> 0]]
    /\ work = [a \in Agents |-> NoWork]
    /\ alive = [a \in Agents |-> TRUE]
    /\ pass = Idle
    /\ ledger = {}

-----------------------------------------------------------------------------
(* Claims (PROTOCOL section 4)                                             *)

(***************************************************************************)
(* Agent a calls dibs on the set S.  The request is all or nothing: it is  *)
(* granted only if no entity in S is held by another agent.  There is no   *)
(* Deny action.  A denied request changes nothing, so in the model the     *)
(* action is simply not enabled.                                           *)
(*                                                                         *)
(* The coordinator does not check that a is working from the current       *)
(* trunk.  The grant tells the agent which version is current and the      *)
(* agent is expected to sync.  The freshness step of the pass is what      *)
(* catches an agent that did not.                                          *)
(***************************************************************************)
Claim(a, S) ==
    /\ Free(a)
    /\ Open
    /\ S # {}
    /\ S \cap claims[a] = {}
    /\ Has("double_grant") \/ \A e \in S : ~HeldByOther(a, e)
    /\ claims' = [claims EXCEPT ![a] = @ \cup S]
    /\ UNCHANGED <<trunk, base, work, alive, pass, ledger>>

(***************************************************************************)
(* Agent a gives one entity back.  Releasing several is several steps.     *)
(* An agent whose landing is inside the pass is waiting for the answer, so *)
(* it does not release anything until the pass is done.                    *)
(***************************************************************************)
Release(a, e) ==
    /\ Free(a)
    /\ e \in claims[a]
    /\ claims' = [claims EXCEPT ![a] = @ \ {e}]
    /\ UNCHANGED <<trunk, base, work, alive, pass, ledger>>

(***************************************************************************)
(* The coordinator drops a claim because its lease ran out.  The model has *)
(* no clock.  A lease can run out at any moment, whether the holder is     *)
(* dead or only slow, so every timing is covered.                          *)
(*                                                                         *)
(* One exception: the claims of the agent whose landing is inside the pass *)
(* are pinned until the pass is done with it.  Without the pin a lease     *)
(* could run out while the check runs and the landing would change an      *)
(* entity its agent no longer holds.  Broken_UnpinnedLease shows that.     *)
(***************************************************************************)
Expire(a, e) ==
    /\ e \in claims[a]
    /\ Has("unpinned_lease") \/ pass.agent # a
    /\ claims' = [claims EXCEPT ![a] = @ \ {e}]
    /\ UNCHANGED <<trunk, base, work, alive, pass, ledger>>

-----------------------------------------------------------------------------
(* The agent's worktree                                                    *)

(***************************************************************************)
(* Agent a brings its worktree up to the trunk.  An edit that was written  *)
(* against text the trunk has since replaced does not survive: the agent   *)
(* has to redo it on the new text.  Edits to entities the trunk did not    *)
(* touch carry over.                                                       *)
(*                                                                         *)
(* With the sloppy_sync fault the stale edit is kept.  The base then says  *)
(* "current" while the edit was written against something older, and the   *)
(* pass has no way to tell.                                                *)
(***************************************************************************)
Sync(a) ==
    LET stale == {e \in Footprint(a) : work[a][e] # trunk[e]}
        kept == IF Has("sloppy_sync") THEN Footprint(a) ELSE Footprint(a) \ stale
    IN  /\ Free(a)
        /\ Open
        /\ base[a] # trunk
        /\ base' = [base EXCEPT ![a] = trunk]
        /\ work' = [work EXCEPT ![a] = [e \in kept |-> work[a][e]]]
        /\ UNCHANGED <<trunk, claims, alive, pass, ledger>>

(***************************************************************************)
(* Agent a edits entity e in its worktree.  The edit is written against    *)
(* the version a has locally.                                              *)
(*                                                                         *)
(* With EditHook the editor refuses the edit unless a holds e.  Without it *)
(* (no hook installed, or an agent that writes files some other way) any   *)
(* agent can edit anything, and only the pass stands between that edit and *)
(* the trunk.                                                              *)
(***************************************************************************)
Edit(a, e) ==
    /\ Free(a)
    /\ Open
    /\ e \notin Footprint(a)
    /\ EditHook => e \in claims[a]
    /\ work' = [work EXCEPT ![a] = (e :> base[a][e]) @@ @]
    /\ UNCHANGED <<trunk, claims, base, alive, pass, ledger>>

(***************************************************************************)
(* A crashed agent never acts again, so nothing can depend on its worktree *)
(* and the model forgets it.  This only keeps the state space small.  The  *)
(* claims of the agent stay behind in the coordinator.                     *)
(***************************************************************************)
Forget(a) ==
    /\ base' = [base EXCEPT ![a] = [e \in Entities |-> 0]]
    /\ work' = [work EXCEPT ![a] = NoWork]

(***************************************************************************)
(* Agent a stops for good, at any point, including while its landing is    *)
(* inside the pass.  In that case the pass still has the submitted commit, *)
(* so the worktree is kept until the pass is done with it.                 *)
(***************************************************************************)
Crash(a) ==
    /\ alive[a]
    /\ alive' = [alive EXCEPT ![a] = FALSE]
    /\ IF pass.agent = a THEN UNCHANGED <<base, work>> ELSE Forget(a)
    /\ UNCHANGED <<trunk, claims, pass, ledger>>

-----------------------------------------------------------------------------
(* Landing (PROTOCOL section 5)                                            *)

(***************************************************************************)
(* Agent a asks to land its edits.  The pass takes one landing at a time.  *)
(* The order in which waiting agents get in is left open, so every order   *)
(* is explored.                                                            *)
(***************************************************************************)
Submit(a) ==
    /\ Free(a)
    /\ Open
    /\ pass = Idle
    /\ Footprint(a) # {}
    /\ pass' = [agent |-> a, phase |-> "claims", green |-> FALSE]
    /\ UNCHANGED <<trunk, claims, base, work, alive, ledger>>

(* The pass moves the landing to its next step.                            *)
Proceed(phase) ==
    /\ pass' = [pass EXCEPT !.phase = phase]
    /\ UNCHANGED <<trunk, claims, base, work, alive, ledger>>

(***************************************************************************)
(* The pass turns the landing down.  The trunk does not move and the       *)
(* agent keeps its claims and its worktree.                                *)
(***************************************************************************)
Reject ==
    /\ pass' = Idle
    /\ IF alive[pass.agent] THEN UNCHANGED <<base, work>> ELSE Forget(pass.agent)
    /\ UNCHANGED <<trunk, claims, alive, ledger>>

(***************************************************************************)
(* Step 1, claims.  Every footprint entity must be held by the agent.      *)
(* Otherwise the landing is rejected as "unclaimed".                       *)
(***************************************************************************)
PassClaims ==
    /\ pass.phase = "claims"
    /\ IF Has("skip_claims") \/ Footprint(pass.agent) \subseteq claims[pass.agent]
       THEN Proceed("freshness")
       ELSE Reject

(***************************************************************************)
(* Step 2, freshness.  For every footprint entity the version the agent    *)
(* started from must be the version on the trunk now.  Otherwise the       *)
(* landing is rejected as "stale".  The pass can only see the base of the  *)
(* submitted commit, so that is what it compares.                          *)
(***************************************************************************)
Fresh(a) == \A e \in Footprint(a) : base[a][e] = trunk[e]

PassFreshness ==
    /\ pass.phase = "freshness"
    /\ IF Has("skip_freshness") \/ Fresh(pass.agent)
       THEN Proceed("merge")
       ELSE Reject

(***************************************************************************)
(* Step 3, merge.  The model treats an entity as indivisible: the merged   *)
(* tree takes the landing's text for every footprint entity and the        *)
(* trunk's text for the rest.  The protocol says that after steps 1 and 2  *)
(* this merge cannot conflict at the entity level.  The invariant          *)
(* MergeClean checks that claim instead of assuming it.                    *)
(***************************************************************************)
PassMerge ==
    /\ pass.phase = "merge"
    /\ Proceed("check")

(***************************************************************************)
(* Step 4, check.  The project's check runs on the merged tree.  The model *)
(* knows nothing about the code, so the check may pass or fail at will.    *)
(* A failed check rejects the landing as "check_failed".                   *)
(***************************************************************************)
PassCheck ==
    /\ pass.phase = "check"
    /\ \E passed \in BOOLEAN :
          IF passed
          THEN /\ pass' = [pass EXCEPT !.phase = "advance", !.green = TRUE]
               /\ UNCHANGED <<trunk, claims, base, work, alive, ledger>>
          ELSE IF Has("skip_check") THEN Proceed("advance") ELSE Reject

(***************************************************************************)
(* Step 5, advance.  The trunk takes the landing: every footprint entity   *)
(* gets its next version.  A receipt goes into the ledger.  The agent's    *)
(* claims are released unless it asked to keep them.  The keep choice is   *)
(* made at submit time in the real system; nothing reads it before this    *)
(* step, so choosing it here gives the same behaviors.                     *)
(*                                                                         *)
(* The receipt records, for the moment of the advance: which of the        *)
(* footprint entities the agent held, the version each edit was written    *)
(* against, the version each edit replaced, and the check result.          *)
(*                                                                         *)
(* Afterwards the agent's worktree is at its own commit, so it is current  *)
(* for the entities it landed and no fresher than before for the others.   *)
(***************************************************************************)
PassAdvance ==
    LET a == pass.agent
        fp == Footprint(a)
        landed == [e \in Entities |-> IF e \in fp THEN trunk[e] + 1 ELSE trunk[e]]
        receipt == [agent |-> a,
                    seen |-> work[a],
                    replaced |-> [e \in fp |-> trunk[e]],
                    held |-> fp \cap claims[a],
                    green |-> pass.green]
    IN  /\ pass.phase = "advance"
        /\ trunk' = landed
        /\ ledger' = ledger \cup {receipt}
        /\ \E keep \in BOOLEAN :
              claims' = IF keep THEN claims ELSE [claims EXCEPT ![a] = {}]
        /\ IF alive[a]
           THEN /\ base' = [base EXCEPT ![a] =
                              [e \in Entities |-> IF e \in fp THEN landed[e] ELSE @[e]]]
                /\ work' = [work EXCEPT ![a] = NoWork]
           ELSE Forget(a)
        /\ pass' = Idle
        /\ UNCHANGED alive

(* The five steps of the pass.                                             *)
PassStep == PassClaims \/ PassFreshness \/ PassMerge \/ PassCheck \/ PassAdvance

(* A landing from start to finish.                                         *)
Land == (\E a \in Agents : Submit(a)) \/ PassStep

-----------------------------------------------------------------------------
(* The whole system                                                        *)

Next ==
    \/ \E a \in Agents, S \in SUBSET Entities : Claim(a, S)
    \/ \E a \in Agents, e \in Entities : Release(a, e) \/ Expire(a, e) \/ Edit(a, e)
    \/ \E a \in Agents : Sync(a) \/ Crash(a)
    \/ Land

(***************************************************************************)
(* Safety only.  No step is ever forced, so an agent may stop at any time  *)
(* and the coordinator may be arbitrarily slow.                            *)
(***************************************************************************)
Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
(* Safety                                                                  *)

TypeOK ==
    /\ trunk \in [Entities -> Versions]
    /\ claims \in [Agents -> SUBSET Entities]
    /\ base \in [Agents -> [Entities -> Versions]]
    /\ DOMAIN work = Agents
    /\ \A a \in Agents :
          /\ Footprint(a) \subseteq Entities
          /\ \A e \in Footprint(a) : work[a][e] \in Versions
    /\ alive \in [Agents -> BOOLEAN]
    /\ pass \in [agent : Agents \cup {Nobody}, phase : Phases, green : BOOLEAN]
    /\ (pass.agent = Nobody) <=> (pass.phase = "idle")
    /\ \A r \in ledger :
          /\ r.agent \in Agents
          /\ DOMAIN r.seen \subseteq Entities
          /\ DOMAIN r.replaced = DOMAIN r.seen
          /\ r.held \subseteq DOMAIN r.seen
          /\ r.green \in BOOLEAN

(* No two agents hold dibs on the same entity at once.                     *)
Exclusive ==
    \A a, b \in Agents : a # b => claims[a] \cap claims[b] = {}

(***************************************************************************)
(* Every entity changed on the trunk was held by the agent that landed the *)
(* change at the moment it landed.                                         *)
(***************************************************************************)
Claimed ==
    \A r \in ledger : r.held = DOMAIN r.seen

(***************************************************************************)
(* A landing never replaces a version of an entity other than the one its  *)
(* edit was written against.  A violation is a lost update: somebody's     *)
(* landed change is overwritten by an agent that never saw it.             *)
(***************************************************************************)
NoLostUpdate ==
    \A r \in ledger : \A e \in DOMAIN r.seen : r.seen[e] = r.replaced[e]

(* The trunk only advances through a passed check.                         *)
Green ==
    \A r \in ledger : r.green

(***************************************************************************)
(* The three invariants above speak about receipts.  This one ties the     *)
(* receipts to the trunk: every version step of every entity is accounted  *)
(* for by a receipt, so nothing reaches the trunk around the pass.         *)
(***************************************************************************)
LedgerComplete ==
    \A e \in Entities : \A v \in Versions :
        v < trunk[e] =>
            \E r \in ledger : e \in DOMAIN r.replaced /\ r.replaced[e] = v

(***************************************************************************)
(* PROTOCOL section 5, step 3: given steps 1 and 2 the merge has no        *)
(* conflict at the entity level.  A conflict would be an entity that both  *)
(* the landing and the trunk changed since the landing's base.             *)
(***************************************************************************)
MergeClean ==
    pass.phase \in {"merge", "check", "advance"} => Fresh(pass.agent)

(***************************************************************************)
(* Once a landing is past step 1 its agent holds its whole footprint until *)
(* the pass is done.  This is the reason Claimed holds.                    *)
(***************************************************************************)
Covered ==
    pass.phase \in {"freshness", "merge", "check", "advance"} =>
        Footprint(pass.agent) \subseteq claims[pass.agent]

(***************************************************************************)
(* With an honest sync an edit is always written against the base, which   *)
(* is why comparing bases in step 2 is enough.                             *)
(***************************************************************************)
EditsOnBase ==
    \A a \in Agents : \A e \in Footprint(a) : work[a][e] = base[a][e]

(* A worktree is never ahead of the trunk.                                 *)
BaseBehind ==
    \A a \in Agents : \A e \in Entities : base[a][e] <= trunk[e]

(***************************************************************************)
(* Not a property of the protocol, and false on purpose.  It says no       *)
(* entity is ever landed by two different agents.  Asking TLC to check it  *)
(* makes TLC print a behavior in which one agent lands an entity and       *)
(* another agent then claims it, syncs, edits it and lands it too.  That   *)
(* shows the invariants above do not hold merely because the model cannot  *)
(* get work onto the trunk.                                                *)
(***************************************************************************)
NeverHandedOver ==
    \A r1, r2 \in ledger :
        r1.agent # r2.agent => DOMAIN r1.seen \cap DOMAIN r2.seen = {}

-----------------------------------------------------------------------------
(* Liveness                                                                *)

(***************************************************************************)
(* If the holder of a claim has stopped for good, the claim is eventually  *)
(* gone.  A dead agent cannot block the team.                              *)
(***************************************************************************)
Live ==
    \A a \in Agents, e \in Entities :
        (~alive[a] /\ e \in claims[a]) ~> (e \notin claims[a])

(***************************************************************************)
(* Live needs two fairness assumptions, both about the coordinator and     *)
(* none about the agents.                                                  *)
(*                                                                         *)
(* ExpiryFair: for every agent a and entity e, if the step "the lease of   *)
(* dead agent a on e runs out" stays possible forever, it eventually       *)
(* happens.  That is weak fairness on Expire(a, e) restricted to crashed   *)
(* holders.  It says the lease timer of a holder that no longer renews     *)
(* does fire.  Nothing is assumed about the leases of live agents.         *)
(*                                                                         *)
(* PassFair: if the pass has a step to take and that stays true forever,   *)
(* it eventually takes one.  That is weak fairness on PassStep.  It says   *)
(* the pass finishes every landing it started, which in the real system    *)
(* rests on the time limit of the check.  It is needed because claims are  *)
(* pinned while their holder's landing is inside the pass.                 *)
(***************************************************************************)
ExpiryFair ==
    \A a \in Agents, e \in Entities : WF_vars(~alive[a] /\ Expire(a, e))

PassFair == WF_vars(PassStep)

LiveSpec == Spec /\ ExpiryFair /\ PassFair

(* Too weak on purpose: the pass may stall forever.  Live fails.           *)
ExpiryOnlySpec == Spec /\ ExpiryFair

-----------------------------------------------------------------------------
(* For the model checker                                                   *)

(***************************************************************************)
(* Agents are interchangeable and so are entities.  TLC may treat states   *)
(* that differ only by renaming as one state.  Used for the safety runs    *)
(* only; symmetry reduction is not sound for liveness checking.            *)
(***************************************************************************)
Symmetry == Permutations(Agents) \cup Permutations(Entities)

=============================================================================
