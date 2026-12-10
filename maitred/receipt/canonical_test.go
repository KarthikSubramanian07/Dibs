package receipt

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// esc turns the notation U+XXXX into a JSON escape, backslash u and four hex
// digits. lit turns it into the character itself. Spelling test inputs this
// way keeps the source free of escapes that tools along the way might decode.
func esc(s string) string {
	return uPlus.ReplaceAllString(s, "\\u$1")
}

func lit(s string) string {
	return uPlus.ReplaceAllStringFunc(s, func(m string) string {
		n, err := strconv.ParseUint(m[2:], 16, 32)
		if err != nil {
			panic(err)
		}
		return string(rune(n))
	})
}

var uPlus = regexp.MustCompile(`U\+([0-9a-f]{4})`)

func TestCanonical(t *testing.T) {
	cases := []struct {
		name, in, want string
	}{
		{"sorts keys", `{"b":1,"a":2}`, `{"a":2,"b":1}`},
		{"sorts nested keys", `{"z":{"y":1,"x":2},"a":[{"d":1,"c":2}]}`, `{"a":[{"c":2,"d":1}],"z":{"x":2,"y":1}}`},
		{"keeps array order", `[3,1,2]`, `[3,1,2]`},
		{"strips whitespace", "{ \"a\" : [ 1 , 2 ] ,\n\t\"b\" : null }", `{"a":[1,2],"b":null}`},
		{"literals", `[true,false,null]`, `[true,false,null]`},
		{"negative and large integers", `[-1,0,4294967296,9007199254740991,-9007199254740991]`, `[-1,0,4294967296,9007199254740991,-9007199254740991]`},
		{"empty containers", `{"a":{},"b":[]}`, `{"a":{},"b":[]}`},
		{"short escapes", esc(`"U+0022U+005cU+000aU+000dU+0009U+0008U+000c"`), `"\"\\\n\r\t\b\f"`},
		{"other control characters", esc(`"U+0000U+0001U+001fU+000b"`), esc(`"U+0000U+0001U+001fU+000b"`)},
		{"uppercase escape digits become lowercase", `"` + esc("U+001f")[:2] + `001F"`, esc(`"U+001f"`)},
		{"html characters stay", esc(`"U+003cU+003eU+0026 <>&"`), `"<>& <>&"`},
		{"slash is not escaped", `"a\/b"`, `"a/b"`},
		{"non-ascii stays", esc(`"U+00e9U+4e2dU+d83dU+de00"`), lit(`"U+00e9U+4e2d`) + "\U0001F600\""},
		{"del and line separators stay", esc(`"U+007fU+2028U+2029"`), lit(`"U+007fU+2028U+2029"`)},
		{"keys sort by code point not utf-16", esc(`{"U+d83dU+de00":1,"U+ffff":2,"a":3}`), lit(`{"a":3,"U+ffff":2,"`) + "\U0001F600\":1}"},
		{"key escapes", `{"a\"b":1}`, `{"a\"b":1}`},
		{"a backslash followed by text that looks like a surrogate", `"\\` + esc("U+d800")[1:] + `"`, `"\\` + esc("U+d800")[1:] + `"`},
		{"a surrogate pair", esc(`"xU+d83dU+de00y"`), "\"x\U0001F600y\""},
		{"uppercase and lowercase keys", `{"b":1,"B":2,"a":3,"A":4}`, `{"A":4,"B":2,"a":3,"b":1}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Canonical([]byte(tc.in))
			if err != nil {
				t.Fatalf("Canonical(%s): %v", tc.in, err)
			}
			if string(got) != tc.want {
				t.Fatalf("Canonical(%s)\n got %s\nwant %s", tc.in, got, tc.want)
			}
		})
	}
}

func TestCanonicalRejects(t *testing.T) {
	cases := []struct{ name, in string }{
		{"float", `{"a":1.5}`},
		{"float that is whole", `{"a":1.0}`},
		{"exponent", `{"a":1e3}`},
		{"negative zero", `[-0]`},
		{"duplicate key", `{"a":1,"a":2}`},
		{"duplicate key after escape", esc(`{"a":1,"U+0061":2}`)},
		{"nested duplicate key", `{"x":[{"k":1,"k":1}]}`},
		{"trailing data", `{} {}`},
		{"empty input", ``},
		{"truncated", `{"a":`},
		{"missing comma", `{"a":1 "b":2}`},
		{"invalid utf-8", "\"\xff\""},
		{"bare word", `nope`},
		{"two to the 53", `[9007199254740992]`},
		{"minus two to the 53", `[-9007199254740992]`},
		{"past 64 bits", `[123456789012345678901234567890]`},
		{"lone high surrogate", esc(`"U+d800"`)},
		{"lone low surrogate", esc(`"U+de00"`)},
		{"high surrogate before a plain escape", esc(`"U+d83dU+0041"`)},
		{"high surrogate before text", esc(`"U+d83dx"`)},
		{"low surrogate first", esc(`"U+de00U+d83d"`)},
		{"lone surrogate in a key", esc(`{"U+dfff":1}`)},
		{"byte order mark", lit("U+feff") + `{}`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := Canonical([]byte(tc.in))
			if err == nil {
				t.Fatalf("Canonical(%q) = %s, want an error", tc.in, got)
			}
			if !errors.Is(err, ErrNotCanonical) {
				t.Fatalf("Canonical(%q) error %v does not wrap ErrNotCanonical", tc.in, err)
			}
		})
	}
}

// randomDoc builds a random JSON value from the subset the receipt format
// allows. Strings are drawn from an alphabet chosen to hit every escape
// class and several UTF-8 widths.
func randomDoc(r *rand.Rand, depth int) any {
	alphabet := []rune{'a', 'Z', '0', ' ', '"', '\\', '/', '\n', '\r', '\t', '\b', '\f', 0, 1, 0x1f, 0x7f, '<', '>', '&', 'é', '中', '😀', 0x2028, 0xffff}
	str := func() string {
		n := r.IntN(6)
		var b strings.Builder
		for range n {
			b.WriteRune(alphabet[r.IntN(len(alphabet))])
		}
		return b.String()
	}
	kind := r.IntN(7)
	if depth <= 0 && kind >= 5 {
		kind = r.IntN(5)
	}
	switch kind {
	case 0:
		return nil
	case 1:
		return r.IntN(2) == 0
	case 2:
		return json.Number(fmt.Sprint(r.Int64N(2_000_000) - 1_000_000))
	case 3:
		return json.Number(fmt.Sprint(r.Int64N(MaxSafeInteger + 1)))
	case 4:
		return str()
	case 5:
		arr := make([]any, r.IntN(4))
		for i := range arr {
			arr[i] = randomDoc(r, depth-1)
		}
		return arr
	default:
		obj := map[string]any{}
		for range r.IntN(5) {
			obj[str()] = randomDoc(r, depth-1)
		}
		return obj
	}
}

// TestCanonicalProperties checks, on random documents, that the canonical
// form does not depend on how the input was written, that canonicalizing
// twice changes nothing, and that no information is lost.
func TestCanonicalProperties(t *testing.T) {
	r := rand.New(rand.NewPCG(7, 11))
	for i := range 2000 {
		doc := randomDoc(r, 4)

		// Two spellings of the same value: compact with Go's HTML and
		// U+2028 escapes, and indented without them.
		compact, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		var pretty bytes.Buffer
		enc := json.NewEncoder(&pretty)
		enc.SetEscapeHTML(false)
		enc.SetIndent(" ", "\t")
		if err := enc.Encode(doc); err != nil {
			t.Fatal(err)
		}

		a, err := Canonical(compact)
		if err != nil {
			t.Fatalf("case %d: %v\n%s", i, err, compact)
		}
		b, err := Canonical(pretty.Bytes())
		if err != nil {
			t.Fatalf("case %d: %v\n%s", i, err, pretty.Bytes())
		}
		if !bytes.Equal(a, b) {
			t.Fatalf("case %d: spelling changed the canonical form\n%s\n%s", i, a, b)
		}
		again, err := Canonical(a)
		if err != nil || !bytes.Equal(a, again) {
			t.Fatalf("case %d: not idempotent (%v)\n%s\n%s", i, err, a, again)
		}
		if !json.Valid(a) {
			t.Fatalf("case %d: canonical form is not valid JSON\n%s", i, a)
		}

		var want, got any
		mustDecode(t, compact, &want)
		mustDecode(t, a, &got)
		wantJSON, _ := json.Marshal(want)
		gotJSON, _ := json.Marshal(got)
		if !bytes.Equal(wantJSON, gotJSON) {
			t.Fatalf("case %d: value changed\n in %s\nout %s", i, wantJSON, gotJSON)
		}
	}
}

func mustDecode(t *testing.T, doc []byte, into *any) {
	t.Helper()
	dec := json.NewDecoder(bytes.NewReader(doc))
	dec.UseNumber()
	if err := dec.Decode(into); err != nil {
		t.Fatalf("decode %s: %v", doc, err)
	}
}

// TestSumKnownAnswers pins the hash function to the official BLAKE3 test
// vectors for the empty input and for one byte of zero.
func TestSumKnownAnswers(t *testing.T) {
	cases := []struct {
		in   []byte
		want string
	}{
		{nil, "af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262"},
		{[]byte{0}, "2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213"},
	}
	for _, tc := range cases {
		sum := Sum(tc.in)
		if got := hex.EncodeToString(sum[:]); got != tc.want {
			t.Errorf("Sum(%x) = %s, want %s", tc.in, got, tc.want)
		}
	}
}

func TestParseHash(t *testing.T) {
	sum := Sum([]byte("dibs"))
	got, err := ParseHash(HashString(sum))
	if err != nil || got != sum {
		t.Fatalf("round trip failed: %v", err)
	}
	if _, err := ParseHash(ZeroHash); err != nil {
		t.Fatalf("ZeroHash should parse: %v", err)
	}
	for _, bad := range []string{
		"",
		"b3:",
		strings.TrimPrefix(ZeroHash, HashPrefix),
		"B3:" + ZeroHash[3:],
		"b3:" + strings.Repeat("A", 64),
		"b3:" + strings.Repeat("g", 64),
		ZeroHash + "0",
	} {
		if _, err := ParseHash(bad); err == nil {
			t.Errorf("ParseHash(%q) should fail", bad)
		}
	}
}
