package receipt

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"strings"
)

// ParseSeed reads a 32 byte seed written as 64 hex digits or as base64.
func ParseSeed(text string) ([]byte, error) {
	text = strings.TrimSpace(text)
	if len(text) == 2*ed25519.SeedSize {
		if seed, err := hex.DecodeString(text); err == nil {
			return seed, nil
		}
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding} {
		if seed, err := enc.DecodeString(text); err == nil && len(seed) == ed25519.SeedSize {
			return seed, nil
		}
	}
	// The text is secret, so the error says nothing about its content.
	return nil, errors.New("signing seed must be 32 bytes as 64 hex digits or base64")
}

// LoadOrCreateKey returns the signer whose seed is stored in path, creating
// the file with a fresh random seed on first use. The file is readable by
// its owner only. A key file that other users can read is refused, the same
// way ssh refuses a private key with loose permissions.
func LoadOrCreateKey(path string) (*Signer, error) {
	info, err := os.Stat(path)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return createKey(path)
	case err != nil:
		return nil, err
	}
	if info.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("key file %s is readable by other users (mode %04o), want 0600", path, info.Mode().Perm())
	}
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	seed, err := ParseSeed(string(text))
	if err != nil {
		return nil, fmt.Errorf("key file %s: %w", path, err)
	}
	return NewSigner(seed)
}

func createKey(path string) (*Signer, error) {
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	// O_EXCL: never overwrite a key that appeared since the Stat.
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, err
	}
	if _, err := f.WriteString(base64.StdEncoding.EncodeToString(seed) + "\n"); err != nil {
		f.Close()
		return nil, err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return nil, err
	}
	if err := f.Close(); err != nil {
		return nil, err
	}
	return NewSigner(seed)
}
