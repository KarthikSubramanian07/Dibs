// Package sim holds the simulation test of maitred: scripted agents that
// claim, edit, land, go quiet and come back, driven against the real HTTP
// server over a real Git repository.
//
// The simulation does not look inside the server to decide whether a run was
// correct. It hands the event log to package audit, which checks the four
// safety properties of PROTOCOL section 5, and it checks the trunk itself
// with Git: every commit on it has a receipt, changes only what the receipt
// says, and passes the check.
//
// There is no code here outside the test. The package exists so that
// `go test ./...` finds it.
package sim
