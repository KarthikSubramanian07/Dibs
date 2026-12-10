package house

import (
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// limiter is a token bucket per client address.
type limiter struct {
	mu      sync.Mutex
	rate    float64 // tokens per second
	burst   float64
	buckets map[string]*bucket
	streams map[string]int
}

type bucket struct {
	tokens float64
	last   time.Time
}

func newLimiter(rate float64, burst int) *limiter {
	return &limiter{rate: rate, burst: float64(burst), buckets: map[string]*bucket{}, streams: map[string]int{}}
}

// allow takes a token for the client, or says how long to wait for one.
func (l *limiter) allow(client string, now time.Time) (bool, time.Duration) {
	if l.rate <= 0 {
		return true, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	b := l.buckets[client]
	if b == nil {
		b = &bucket{tokens: l.burst, last: now}
		l.buckets[client] = b
	}
	b.tokens = min(l.burst, b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now
	if b.tokens >= 1 {
		b.tokens--
		return true, 0
	}
	return false, time.Duration((1 - b.tokens) / l.rate * float64(time.Second))
}

// openStream counts an event stream of the client, up to max at once.
func (l *limiter) openStream(client string, max int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if max > 0 && l.streams[client] >= max {
		return false
	}
	l.streams[client]++
	return true
}

func (l *limiter) closeStream(client string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.streams[client]--; l.streams[client] <= 0 {
		delete(l.streams, client)
	}
}

// prune forgets clients whose bucket has been full for a while.
func (l *limiter) prune(before time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for client, b := range l.buckets {
		if b.last.Before(before) {
			delete(l.buckets, client)
		}
	}
}

// clientAddress is who a request is from. Behind a proxy that appends to
// X-Forwarded-For, the last entry is the address the proxy saw; entries
// before it are whatever the client chose to send.
func clientAddress(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if fwd := r.Header.Values("X-Forwarded-For"); len(fwd) > 0 {
			parts := strings.Split(fwd[len(fwd)-1], ",")
			if last := strings.TrimSpace(parts[len(parts)-1]); last != "" {
				return last
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
