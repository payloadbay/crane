package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const maximumBody = 1048576

var (
	methods          = map[string]bool{"GET": true, "POST": true, "PUT": true, "PATCH": true, "DELETE": true, "HEAD": true, "OPTIONS": true}
	forbiddenHeaders = map[string]bool{"host": true, "connection": true, "content-length": true, "transfer-encoding": true, "upgrade": true, "proxy-authorization": true, "proxy-authenticate": true, "trailer": true, "te": true, "keep-alive": true, "x-payloadbay-delivery-id": true}
	uuidPattern      = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	base64Pattern    = regexp.MustCompile(`^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$`)
	keyPattern       = regexp.MustCompile(`^[a-f0-9]{64}$`)
	retryable        = map[int]bool{408: true, 425: true, 429: true}
)

// Neither client uses a proxy from the environment, and neither follows redirects: Core's redirects are errors, and a
// receiver's redirect is reported as its status. The local client forwards Accept-Encoding as given and never
// decompresses, so the receiver gets the original headers and the Crane reports the bytes it got.
var (
	coreClient = &http.Client{
		Transport:     &http.Transport{Proxy: nil, ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 4, IdleConnTimeout: 90 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return Failure("redirect_refused") },
	}
	localClient = &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableCompression: true, MaxIdleConnsPerHost: 4, IdleConnTimeout: 90 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
)

// Result is what one claim led to: "idle" (nothing waiting), "reported" (delivered and acknowledged) or "lease_lost"
// (Core refused the report because the lease had ended). Status is the receiver's status for a reported delivery, or 0
// when the receiver could not be reached.
type Result struct {
	State      string
	DeliveryID string
	Status     int
}

type delivery struct {
	id, leaseToken, method string
	body                   []byte
	headers                http.Header
	remaining              time.Duration
	deadline               time.Time
}

// report is the result sent to Core: the receiver's answer, or a network error.
type report struct {
	Status       *int    `json:"status,omitempty"`
	BodyBase64   *string `json:"bodyBase64,omitempty"`
	ContentType  *string `json:"contentType,omitempty"`
	NetworkError string  `json:"networkError,omitempty"`
}

var localFailure = report{NetworkError: "local_delivery_failed"}

// RunOnce claims at most one delivery, replays it to the receiver and reports the outcome. Cancelling ctx stops the
// work in flight; a cancelled delivery is never reported as a success.
func RunOnce(ctx context.Context, config Config) (Result, error) {
	claimContext, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	request, err := http.NewRequestWithContext(claimContext, http.MethodPost, config.Server+"/api/v1/crane/claim", nil)
	if err != nil {
		return Result{}, err
	}
	request.Header.Set("Authorization", "Bearer "+config.Token)
	response, err := coreClient.Do(request)
	if err != nil {
		return Result{}, transportError(ctx, "claim_unavailable")
	}
	defer response.Body.Close()
	switch {
	case response.StatusCode == http.StatusNoContent:
		return Result{State: "idle"}, nil
	case response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden:
		return Result{}, ErrAuthorizationDenied
	case response.StatusCode < 200 || response.StatusCode > 299:
		return Result{}, Failure("claim_unavailable")
	}
	raw, err := boundedBody(response.Body, 1500000)
	if err != nil {
		return Result{}, transportError(ctx, "claim_unavailable")
	}
	var envelope map[string]any
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return Result{}, Failure("invalid_delivery")
	}
	work, err := deliveryEnvelope(envelope)
	if err != nil {
		refuse(ctx, config, envelope)
		return Result{}, err
	}

	result := deliver(ctx, config, work)
	if ctx.Err() != nil {
		return Result{}, ErrCancelled
	}
	committed, err := acknowledge(ctx, config, work, result)
	if err != nil {
		return Result{}, err
	}
	if !committed {
		return Result{State: "lease_lost", DeliveryID: work.id}, nil
	}
	status := 0
	if result.Status != nil {
		status = *result.Status
	}

	return Result{State: "reported", DeliveryID: work.id, Status: status}, nil
}

func transportError(ctx context.Context, code Failure) error {
	if ctx.Err() != nil {
		return ErrCancelled
	}

	return code
}

// deliver sends the request to the receiver and returns its answer, at most 64 KiB of it, or a network error.
func deliver(ctx context.Context, config Config, work delivery) report {
	limit := min(config.Timeout, work.remaining-500*time.Millisecond)
	localContext, cancel := context.WithTimeout(ctx, max(time.Millisecond, limit))
	defer cancel()
	var body io.Reader
	if len(work.body) > 0 {
		body = bytes.NewReader(work.body)
	}
	request, err := http.NewRequestWithContext(localContext, work.method, config.Target, body)
	if err != nil {
		return localFailure
	}
	request.Header = work.headers
	if request.Header.Get("User-Agent") == "" {
		// Go would add its own User-Agent; the receiver gets only the headers of the original request.
		request.Header["User-Agent"] = []string{""}
	}
	response, err := localClient.Do(request)
	if err != nil {
		return localFailure
	}
	defer response.Body.Close()
	answer, err := boundedBody(response.Body, 65536)
	if err != nil {
		return localFailure
	}
	status := response.StatusCode
	encoded := base64.StdEncoding.EncodeToString(answer)
	contentType := response.Header.Get("Content-Type")
	if len(contentType) > 1024 {
		contentType = contentType[:1024]
	}

	return report{Status: &status, BodyBase64: &encoded, ContentType: &contentType}
}

func boundedBody(body io.Reader, maximum int) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(body, int64(maximum)+1))
	if err != nil {
		return nil, err
	}
	if len(data) > maximum {
		return nil, Failure("response_too_large")
	}

	return data, nil
}

func text(envelope map[string]any, key string) (string, bool) {
	value, ok := envelope[key].(string)

	return value, ok
}

func usableLease(envelope map[string]any) (string, string, bool) {
	id, okID := text(envelope, "id")
	lease, okLease := text(envelope, "leaseToken")

	return id, lease, okID && okLease && uuidPattern.MatchString(id) && len(lease) >= 16 && len(lease) <= 4096
}

func leaseLeft(envelope map[string]any) (time.Duration, bool) {
	raw, ok := text(envelope, "leaseExpiresAt")
	if !ok {
		return 0, false
	}
	expires, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return 0, false
	}

	return time.Until(expires), true
}

// deliveryEnvelope checks a claimed delivery before anything reaches the receiver.
func deliveryEnvelope(envelope map[string]any) (delivery, error) {
	id, lease, ok := usableLease(envelope)
	if !ok {
		return delivery{}, Failure("invalid_delivery")
	}
	method, _ := text(envelope, "method")
	encoded, okBody := text(envelope, "bodyBase64")
	if !methods[method] || !okBody || len(encoded) > int(math.Ceil(maximumBody/3.0))*4 || !base64Pattern.MatchString(encoded) {
		return delivery{}, Failure("invalid_request")
	}
	key, _ := text(envelope, "idempotencyKey")
	if !keyPattern.MatchString(key) {
		return delivery{}, Failure("invalid_idempotency_key")
	}
	body, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(body) > maximumBody || ((method == "GET" || method == "HEAD") && len(body) > 0) {
		return delivery{}, Failure("invalid_body")
	}
	fields, ok := envelope["headers"].(map[string]any)
	if !ok {
		return delivery{}, Failure("invalid_headers")
	}
	headers := http.Header{}
	size := 0
	for name, raw := range fields {
		value, ok := raw.(string)
		if !ok {
			return delivery{}, Failure("invalid_headers")
		}
		size += len(name) + len(value)
		if size > 16384 {
			return delivery{}, Failure("headers_too_large")
		}
		value = strings.Trim(value, " \t")
		if !validHeaderName(name) || !validHeaderValue(value) {
			return delivery{}, Failure("invalid_headers")
		}
		if !forbiddenHeaders[strings.ToLower(name)] {
			headers.Set(name, value)
		}
	}
	headers.Set("X-Payloadbay-Delivery-Id", key)
	remaining, ok := leaseLeft(envelope)
	if !ok || remaining < time.Second {
		return delivery{}, Failure("lease_expired")
	}

	return delivery{id: id, leaseToken: lease, method: method, body: body, headers: headers, remaining: remaining, deadline: time.Now().Add(remaining)}, nil
}

func validHeaderName(name string) bool {
	if name == "" {
		return false
	}
	for _, c := range []byte(name) {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("!#$%&'*+-.^_`|~", c) >= 0) {
			return false
		}
	}

	return true
}

func validHeaderValue(value string) bool { return !strings.ContainsAny(value, "\x00\r\n") }

// refuse reports a delivery the Crane will not hand to the receiver (malformed, oversized, expired lease) as
// local_delivery_failed within its lease, so Core fails over at once instead of waiting for the lease to expire. It
// needs a usable id and lease token, is best effort and never fails.
func refuse(ctx context.Context, config Config, envelope map[string]any) {
	id, lease, ok := usableLease(envelope)
	if !ok {
		return
	}
	window := 2 * time.Second
	if left, ok := leaseLeft(envelope); ok {
		window = min(left, 30*time.Second)
	}
	_, _ = acknowledge(ctx, config, delivery{id: id, leaseToken: lease, deadline: time.Now().Add(window)}, localFailure)
}

// acknowledge reports the result, retrying the identical report until the lease ends. Core accepts a repeat of the
// same report (204) and refuses anything else with 409 once the lease is stale, so a retry after a dropped connection
// never records a different outcome. It returns true when Core committed the report and false when Core refused it
// (stale lease or invalid report); it fails when the lease ran out while Core stayed unreachable, or when the
// credential was rejected.
func acknowledge(ctx context.Context, config Config, work delivery, result report) (bool, error) {
	target := config.Server + "/api/v1/crane/deliveries/" + url.PathEscape(work.id) + "/complete"
	payload, err := json.Marshal(struct {
		LeaseToken string `json:"leaseToken"`
		Result     report `json:"result"`
	}{work.leaseToken, result})
	if err != nil {
		return false, err
	}
	for attempt := 1; ; attempt++ {
		left := time.Until(work.deadline)
		if left < 250*time.Millisecond {
			return false, Failure("acknowledgement_not_committed")
		}
		status, err := post(ctx, config, target, payload, min(10*time.Second, left))
		switch {
		case err == nil && status >= 200 && status <= 299:
			return true, nil
		case err == nil && (status == http.StatusUnauthorized || status == http.StatusForbidden):
			return false, ErrAuthorizationDenied
		case err == nil && status < 500 && !retryable[status]:
			return false, nil
		case ctx.Err() != nil:
			return false, ErrCancelled
		}
		pause := min(2*time.Second, time.Duration(100<<min(attempt-1, 10))*time.Millisecond, max(0, time.Until(work.deadline)-250*time.Millisecond))
		if !sleep(ctx, pause) {
			return false, ErrCancelled
		}
	}
}

func post(ctx context.Context, config Config, target string, payload []byte, timeout time.Duration) (int, error) {
	postContext, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(postContext, http.MethodPost, target, bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	request.Header.Set("Authorization", "Bearer "+config.Token)
	request.Header.Set("Content-Type", "application/json")
	response, err := coreClient.Do(request)
	if err != nil {
		return 0, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 65536))
	_ = response.Body.Close()

	return response.StatusCode, nil
}

// sleep waits d or until ctx ends; it reports whether the full wait passed.
func sleep(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-ctx.Done():
		return false
	}
}
