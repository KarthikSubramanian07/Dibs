package testrig

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// Answer is an HTTP response from the API.
type Answer struct {
	Status int
	Header http.Header
	Raw    []byte
	// Body is the decoded JSON object, or nil when the response is not
	// JSON.
	Body map[string]any
}

// Error returns the error member of an error response.
func (a Answer) Error() map[string]any {
	e, _ := a.Body["error"].(map[string]any)
	return e
}

// Code returns error.code of an error response.
func (a Answer) Code() string {
	code, _ := a.Error()["code"].(string)
	return code
}

// Call makes one request. A string body is sent as it is, anything else as
// JSON, and nil as no body. The token, when not empty, is the bearer token.
func Call(method, url, token string, body any) (Answer, error) {
	var reader io.Reader
	switch b := body.(type) {
	case nil:
	case string:
		reader = strings.NewReader(b)
	default:
		data, err := json.Marshal(b)
		if err != nil {
			return Answer{}, err
		}
		reader = bytes.NewReader(data)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return Answer{}, err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return Answer{}, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(res.Body)
	if err != nil {
		return Answer{}, err
	}
	a := Answer{Status: res.StatusCode, Header: res.Header, Raw: raw}
	if strings.HasPrefix(res.Header.Get("Content-Type"), "application/json") {
		if err := json.Unmarshal(raw, &a.Body); err != nil {
			return a, fmt.Errorf("%s %s: the body is not a JSON object: %w", method, url, err)
		}
	}
	return a, nil
}
