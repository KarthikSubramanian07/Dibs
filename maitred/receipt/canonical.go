// Package receipt implements Dibs receipts as specified in PROTOCOL section 7:
// the canonical JSON form, the BLAKE3 hash chain and Ed25519 signatures.
//
// maitred writes and signs receipts with this package. The Rust crate
// dibs-receipt reads and verifies them. The two must agree byte for byte on
// the vectors in spec/vectors/receipts.json.
package receipt

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sort"
	"strconv"
	"unicode/utf8"

	"lukechampine.com/blake3"
)

// HashPrefix marks a BLAKE3 digest written as lowercase hex.
const HashPrefix = "b3:"

// ZeroHash is the `prev` value of the first receipt in a chain.
const ZeroHash = HashPrefix + "0000000000000000000000000000000000000000000000000000000000000000"

// MaxSafeInteger is the largest integer magnitude a receipt may hold,
// 2^53 - 1. Receipts are read in browsers, where a larger integer silently
// changes value in JSON.parse. A receipt that changes on its way to the
// verifier is worse than one that is refused.
const MaxSafeInteger = 1<<53 - 1

// ErrNotCanonical is wrapped by every error that Canonical returns for a
// document the receipt format does not allow.
var ErrNotCanonical = errors.New("not representable in canonical form")

// HashString formats a digest the way receipts carry it.
func HashString(sum [32]byte) string {
	return HashPrefix + hex.EncodeToString(sum[:])
}

// ParseHash is the inverse of HashString.
func ParseHash(s string) ([32]byte, error) {
	var out [32]byte
	if len(s) != len(ZeroHash) || s[:len(HashPrefix)] != HashPrefix {
		return out, fmt.Errorf("hash %q: want %q followed by 64 hex digits", s, HashPrefix)
	}
	raw := s[len(HashPrefix):]
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		// Uppercase hex would give one digest two spellings.
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return out, fmt.Errorf("hash %q: not lowercase hex", s)
		}
	}
	if _, err := hex.Decode(out[:], []byte(raw)); err != nil {
		return out, fmt.Errorf("hash %q: %w", s, err)
	}
	return out, nil
}

// Sum hashes data with BLAKE3 and returns the 32 byte digest.
func Sum(data []byte) [32]byte {
	return blake3.Sum256(data)
}

// Canonical rewrites a JSON document in the canonical form used for hashing:
// keys sorted by code point at every level, no whitespace, integers only and
// the shortest string escapes.
//
// It is stricter than a JSON parser on purpose. Anything that two
// implementations could read differently is rejected instead of normalized:
// floats, exponents, negative zero, integers a browser cannot hold exactly,
// duplicate keys, unpaired surrogate escapes and invalid UTF-8.
func Canonical(doc []byte) ([]byte, error) {
	v, err := parse(doc)
	if err != nil {
		return nil, err
	}
	var buf bytes.Buffer
	writeValue(&buf, v)
	return buf.Bytes(), nil
}

// object keeps the members of a JSON object. A map is enough because the
// parser has already rejected duplicate keys and the writer sorts.
type object map[string]any

func parse(doc []byte) (any, error) {
	if !utf8.Valid(doc) {
		return nil, fmt.Errorf("%w: invalid UTF-8", ErrNotCanonical)
	}
	// The token reader below is lenient about some malformed input, so the
	// grammar is checked first.
	if !json.Valid(doc) {
		return nil, fmt.Errorf("%w: not valid JSON", ErrNotCanonical)
	}
	// encoding/json turns an unpaired surrogate escape into U+FFFD without
	// saying so. Two readers must not see two different strings.
	if hasLoneSurrogate(doc) {
		return nil, fmt.Errorf("%w: unpaired surrogate escape", ErrNotCanonical)
	}
	dec := json.NewDecoder(bytes.NewReader(doc))
	dec.UseNumber()
	v, err := parseValue(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, fmt.Errorf("%w: data after the document", ErrNotCanonical)
	}
	return v, nil
}

func parseValue(dec *json.Decoder) (any, error) {
	tok, err := dec.Token()
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrNotCanonical, err)
	}
	switch t := tok.(type) {
	case json.Delim:
		switch t {
		case '{':
			obj := object{}
			for dec.More() {
				keyTok, err := dec.Token()
				if err != nil {
					return nil, fmt.Errorf("%w: %v", ErrNotCanonical, err)
				}
				key, ok := keyTok.(string)
				if !ok {
					return nil, fmt.Errorf("%w: object key is not a string", ErrNotCanonical)
				}
				if _, dup := obj[key]; dup {
					return nil, fmt.Errorf("%w: duplicate key %q", ErrNotCanonical, key)
				}
				val, err := parseValue(dec)
				if err != nil {
					return nil, err
				}
				obj[key] = val
			}
			if _, err := dec.Token(); err != nil {
				return nil, fmt.Errorf("%w: %v", ErrNotCanonical, err)
			}
			return obj, nil
		case '[':
			arr := []any{}
			for dec.More() {
				val, err := parseValue(dec)
				if err != nil {
					return nil, err
				}
				arr = append(arr, val)
			}
			if _, err := dec.Token(); err != nil {
				return nil, fmt.Errorf("%w: %v", ErrNotCanonical, err)
			}
			return arr, nil
		}
		return nil, fmt.Errorf("%w: unexpected %q", ErrNotCanonical, t.String())
	case json.Number:
		if !isCanonicalInt(string(t)) {
			return nil, fmt.Errorf("%w: number %s is not a plain integer", ErrNotCanonical, t)
		}
		if n, err := strconv.ParseInt(string(t), 10, 64); err != nil || n > MaxSafeInteger || n < -MaxSafeInteger {
			return nil, fmt.Errorf("%w: integer %s is outside the range every reader holds exactly", ErrNotCanonical, t)
		}
		return t, nil
	case string, bool, nil:
		return t, nil
	}
	return nil, fmt.Errorf("%w: unexpected token %v", ErrNotCanonical, tok)
}

// isCanonicalInt accepts 0 and optionally negative digit strings without a
// leading zero. The JSON grammar already forbids leading zeros, so this only
// has to exclude fractions, exponents and "-0".
func isCanonicalInt(s string) bool {
	digits := s
	if len(digits) > 0 && digits[0] == '-' {
		digits = digits[1:]
		if digits == "0" {
			return false
		}
	}
	if digits == "" {
		return false
	}
	for i := 0; i < len(digits); i++ {
		if digits[i] < '0' || digits[i] > '9' {
			return false
		}
	}
	return true
}

// hasLoneSurrogate scans valid JSON text for a \u escape in the surrogate
// range that is not half of a high and low pair.
func hasLoneSurrogate(doc []byte) bool {
	surrogate := func(at int) (high, low bool) {
		if at+6 > len(doc) || doc[at] != '\\' || doc[at+1] != 'u' {
			return false, false
		}
		n, err := strconv.ParseUint(string(doc[at+2:at+6]), 16, 16)
		if err != nil {
			return false, false
		}
		return n >= 0xD800 && n <= 0xDBFF, n >= 0xDC00 && n <= 0xDFFF
	}
	inString := false
	for i := 0; i < len(doc); i++ {
		switch c := doc[i]; {
		case !inString:
			inString = c == '"'
		case c == '"':
			inString = false
		case c == '\\':
			high, low := surrogate(i)
			switch {
			case low:
				return true
			case high:
				if _, pair := surrogate(i + 6); !pair {
					return true
				}
				i += 11
			default:
				i++ // skip the escaped character
			}
		}
	}
	return false
}

func writeValue(buf *bytes.Buffer, v any) {
	switch t := v.(type) {
	case object:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		// Go compares strings byte by byte, and UTF-8 byte order is code
		// point order, which is what the protocol asks for.
		sort.Strings(keys)
		buf.WriteByte('{')
		for i, k := range keys {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeString(buf, k)
			buf.WriteByte(':')
			writeValue(buf, t[k])
		}
		buf.WriteByte('}')
	case []any:
		buf.WriteByte('[')
		for i, e := range t {
			if i > 0 {
				buf.WriteByte(',')
			}
			writeValue(buf, e)
		}
		buf.WriteByte(']')
	case json.Number:
		buf.WriteString(string(t))
	case string:
		writeString(buf, t)
	case bool:
		if t {
			buf.WriteString("true")
		} else {
			buf.WriteString("false")
		}
	case nil:
		buf.WriteString("null")
	}
}

const lowerHex = "0123456789abcdef"

// writeString writes a JSON string with the shortest escapes. Only the quote,
// the backslash and control characters below 0x20 are escaped. encoding/json
// cannot be used here because it also escapes <, >, & and U+2028.
func writeString(buf *bytes.Buffer, s string) {
	buf.WriteByte('"')
	start := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 0x20 && c != '"' && c != '\\' {
			continue
		}
		buf.WriteString(s[start:i])
		start = i + 1
		switch c {
		case '"':
			buf.WriteString(`\"`)
		case '\\':
			buf.WriteString(`\\`)
		case '\n':
			buf.WriteString(`\n`)
		case '\r':
			buf.WriteString(`\r`)
		case '\t':
			buf.WriteString(`\t`)
		case '\b':
			buf.WriteString(`\b`)
		case '\f':
			buf.WriteString(`\f`)
		default:
			buf.WriteString(`\u00`)
			buf.WriteByte(lowerHex[c>>4])
			buf.WriteByte(lowerHex[c&0xf])
		}
	}
	buf.WriteString(s[start:])
	buf.WriteByte('"')
}
