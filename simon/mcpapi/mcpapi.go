// Package mcpapi is the Model Context Protocol face of simon: the same
// operations as the HTTP API, as MCP tools over streamable HTTP at /mcp.
//
// Like package api it is a thin layer over coord.Coordinator. An agent
// authenticates with the bearer token from POST /v1/agents, sent as the
// Authorization header of its MCP connection.
package mcpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/KarthikSubramanian07/Dibs/simon/claims"
	"github.com/KarthikSubramanian07/Dibs/simon/coord"
	"github.com/KarthikSubramanian07/Dibs/simon/gate"
)

// errUnauthorized is the answer to a tool call without a valid token.
var errUnauthorized = errors.New("send the bearer token from POST /v1/agents as the Authorization header of the MCP connection")

// Handler returns the streamable HTTP handler that serves the tools.
func Handler(c *coord.Coordinator, version string) http.Handler {
	server := NewServer(c, version)
	return mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return server }, &mcp.StreamableHTTPOptions{
		// Sessions of agents that went away are closed after a while, so
		// a long run does not collect them.
		SessionTimeout: 30 * time.Minute,
	})
}

// MapIn is the input of dibs_map.
type MapIn struct {
	Path string `json:"path,omitempty" jsonschema:"only entities whose path starts with this prefix"`
}

// CallIn is the input of dibs_call.
type CallIn struct {
	Entities []string `json:"entities" jsonschema:"entity ids such as src/a.c#fn:parse, all or nothing"`
	Intent   string   `json:"intent" jsonschema:"what you are going to do, shown to everyone"`
	Wait     bool     `json:"wait,omitempty" jsonschema:"queue if taken instead of being denied"`
}

// CallOut is the answer of dibs_call. A denial is an answer, not an error:
// it comes with free entities nearby to work on instead.
type CallOut struct {
	Granted     bool                  `json:"granted"`
	Queued      bool                  `json:"queued"`
	Reason      string                `json:"reason,omitempty"`
	Entities    []coord.GrantedEntity `json:"entities,omitempty"`
	Trunk       string                `json:"trunk,omitempty"`
	Expires     string                `json:"expires,omitempty"`
	LeaseMS     int64                 `json:"lease_ms"`
	HeadsUp     []claims.HeadsUp      `json:"headsup,omitempty"`
	Holders     []claims.Blocker      `json:"holders,omitempty"`
	Suggestions []string              `json:"suggestions,omitempty"`
	Position    int                   `json:"position,omitempty"`
}

// ReleaseIn is the input of dibs_release.
type ReleaseIn struct {
	Entities []string `json:"entities" jsonschema:"entity ids to give back"`
}

// ReleaseOut is the answer of dibs_release.
type ReleaseOut struct {
	Released []string `json:"released"`
}

// WhoIn is the input of dibs_who.
type WhoIn struct {
	Entity string `json:"entity" jsonschema:"one entity id"`
}

// LandIn is the input of dibs_land.
type LandIn struct {
	Commit string `json:"commit" jsonschema:"the commit to land, in the repository's object store"`
	Keep   bool   `json:"keep,omitempty" jsonschema:"keep the claims after landing"`
}

// LandOut is the answer of dibs_land. A rejection is an answer with the
// reason, not an error.
type LandOut struct {
	Landed    bool            `json:"landed"`
	Trunk     string          `json:"trunk,omitempty"`
	Receipt   uint64          `json:"receipt,omitempty"`
	Released  []string        `json:"released,omitempty"`
	Rejection *gate.Rejection `json:"rejection,omitempty"`
}

// NewServer builds the MCP server with the five tools.
func NewServer(c *coord.Coordinator, version string) *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{Name: "simon", Title: "Dibs coordinator", Version: version}, nil)

	agent := func(req *mcp.CallToolRequest) (string, error) {
		if req.Extra == nil {
			return "", errUnauthorized
		}
		token, ok := strings.CutPrefix(req.Extra.Header.Get("Authorization"), "Bearer ")
		if !ok {
			return "", errUnauthorized
		}
		c.Sweep()
		name, ok := c.Authenticate(strings.TrimSpace(token))
		if !ok {
			return "", errUnauthorized
		}
		return name, nil
	}

	mcp.AddTool(s, &mcp.Tool{
		Name:        "dibs_map",
		Description: "Who holds which function: the trunk commit, every entity with its holder, the coupling edges, the queue and the agents.",
	}, func(ctx context.Context, _ *mcp.CallToolRequest, in MapIn) (*mcp.CallToolResult, coord.Map, error) {
		c.Sweep()
		c.Follow(ctx)
		return nil, c.Map(in.Path), nil
	})

	mcp.AddTool(s, &mcp.Tool{
		Name:        "dibs_call",
		Description: "Call dibs on entities before editing them. Granted: edit freely until the lease runs out. Denied: the answer names who holds them and suggests free entities nearby; take one of those instead of waiting.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in CallIn) (*mcp.CallToolResult, CallOut, error) {
		name, err := agent(req)
		if err != nil {
			return nil, CallOut{}, err
		}
		res, err := c.Claim(ctx, name, in.Entities, in.Intent, in.Wait, 0)
		if err != nil {
			return nil, CallOut{}, err
		}
		out := CallOut{LeaseMS: res.LeaseMS}
		switch res.Outcome {
		case claims.Granted:
			out.Granted, out.Entities, out.Trunk, out.HeadsUp = true, res.Entities, res.Trunk, res.HeadsUp
			out.Expires = res.Expires.Format("2006-01-02T15:04:05.000Z")
		case claims.Queued:
			out.Queued, out.Holders, out.Position = true, res.Holders, res.Position
		default:
			out.Reason, out.Holders, out.Suggestions = res.Reason, res.Holders, res.Suggestions
		}
		return nil, out, nil
	})

	mcp.AddTool(s, &mcp.Tool{
		Name:        "dibs_release",
		Description: "Give back entities you no longer need, so others can take them.",
	}, func(_ context.Context, req *mcp.CallToolRequest, in ReleaseIn) (*mcp.CallToolResult, ReleaseOut, error) {
		name, err := agent(req)
		if err != nil {
			return nil, ReleaseOut{}, err
		}
		released, err := c.Release(name, in.Entities)
		return nil, ReleaseOut{Released: released}, err
	})

	mcp.AddTool(s, &mcp.Tool{
		Name:        "dibs_who",
		Description: "Who holds one entity, if anyone, and until when.",
	}, func(_ context.Context, _ *mcp.CallToolRequest, in WhoIn) (*mcp.CallToolResult, coord.Who, error) {
		c.Sweep()
		w, err := c.Who(in.Entity)
		return nil, w, err
	})

	mcp.AddTool(s, &mcp.Tool{
		Name:        "dibs_land",
		Description: "Land a commit through the gate: it must only change entities you hold, be fresh against the trunk, merge cleanly and pass the check. Returns the signed receipt number, or the reason it was rejected.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in LandIn) (*mcp.CallToolResult, LandOut, error) {
		name, err := agent(req)
		if err != nil {
			return nil, LandOut{}, err
		}
		landed, err := c.Land(ctx, name, in.Commit, in.Keep)
		var rej *gate.Rejection
		switch {
		case err == nil:
			return nil, LandOut{Landed: true, Trunk: landed.Receipt.TrunkAfter, Receipt: landed.Receipt.Seq, Released: landed.Released}, nil
		case errors.As(err, &rej):
			return nil, LandOut{Rejection: rej}, nil
		}
		return nil, LandOut{}, err
	})
	return s
}
