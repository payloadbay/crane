package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"math"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"syscall"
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
	coreTransport = &http.Transport{Proxy: nil, ForceAttemptHTTP2: true, MaxIdleConnsPerHost: 16, IdleConnTimeout: 90 * time.Second, ResponseHeaderTimeout: 30 * time.Second}
	coreClient    = &http.Client{
		Transport:     coreTransport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return Failure("redirect_refused") },
	}
	// The tunnel shares the transport, so acknowledgements reuse its HTTP/2 connection where Core offers one.
	streamClient = coreClient
	localClient  = &http.Client{
		Transport:     &http.Transport{Proxy: nil, DisableCompression: true, MaxIdleConnsPerHost: 16, IdleConnTimeout: 90 * time.Second},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	// A target URL from Core goes through this client, which refuses to connect to a cloud metadata address even when
	// a name only resolves to one at connect time.
	guardedClient = &http.Client{
		Transport: &http.Transport{
			Proxy:               nil,
			DisableCompression:  true,
			MaxIdleConnsPerHost: 16,
			IdleConnTimeout:     90 * time.Second,
			DialContext:         (&net.Dialer{Timeout: 30 * time.Second, Control: refuseMetadata}).DialContext,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	metadataRanges = []netip.Prefix{netip.MustParsePrefix("169.254.0.0/16"), netip.MustParsePrefix("fe80::/10"), netip.MustParsePrefix("fd00:ec2::254/128")}
)

// Result is what one pushed delivery led to: "reported" (delivered and acknowledged) or "lease_lost" (Core refused the
// report because the lease had ended). Status is the receiver's status for a reported delivery, or 0 when the receiver
// could not be reached.
type Result struct {
	State      string
	DeliveryID string
	Status     int
}

type delivery struct {
	id, leaseToken, method string
	target                 string // where the request goes: the target URL from Core, or the configured target
	fromCore               bool   // the target URL came from Core, so only the status is reported back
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

// Handle replays one pushed delivery to the receiver and reports the outcome. An envelope the Crane will not hand to
// the receiver is refused at once. Cancelling ctx stops the work in flight; a cancelled delivery is never reported as a
// success.
func Handle(ctx context.Context, config Config, envelope map[string]any) (Result, error) {
	work, err := deliveryEnvelope(envelope)
	if err == nil {
		work.target, work.fromCore, err = deliveryTarget(config, envelope)
	}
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

// deliver sends the request to the receiver and returns its answer, at most 64 KiB of it, or a network error.
func deliver(ctx context.Context, config Config, work delivery) report {
	limit := min(config.Timeout, work.remaining-500*time.Millisecond)
	localContext, cancel := context.WithTimeout(ctx, max(time.Millisecond, limit))
	defer cancel()
	var body io.Reader
	if len(work.body) > 0 {
		body = bytes.NewReader(work.body)
	}
	request, err := http.NewRequestWithContext(localContext, work.method, work.target, body)
	if err != nil {
		return localFailure
	}
	request.Header = work.headers
	if request.Header.Get("User-Agent") == "" {
		// Go would add its own User-Agent; the receiver gets only the headers of the original request.
		request.Header["User-Agent"] = []string{""}
	}
	client := localClient
	if work.fromCore {
		client = guardedClient
	}
	response, err := client.Do(request)
	if err != nil {
		return localFailure
	}
	defer response.Body.Close()
	status := response.StatusCode
	if work.fromCore {
		// Only the status goes back for a target URL from Core, so such a URL can never be used to read a private service.
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 65536))
		empty := ""

		return report{Status: &status, BodyBase64: &empty, ContentType: &empty}
	}
	answer, err := boundedBody(response.Body, 65536)
	if err != nil {
		return localFailure
	}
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

// deliveryEnvelope checks a pushed delivery before anything reaches the receiver.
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

// deliveryTarget picks where a delivery goes: the envelope's `url` when Core sent one, otherwise the configured
// target. A URL from Core must be http(s) without credentials or fragment, at most 2048 characters, match the allow
// list when one is set, and must not be a cloud metadata address.
func deliveryTarget(config Config, envelope map[string]any) (string, bool, error) {
	raw, present := envelope["url"]
	if !present || raw == nil {
		if config.Target == "" {
			return "", false, Failure("target_missing")
		}

		return config.Target, false, nil
	}
	value, ok := raw.(string)
	if !ok || len(value) > 2048 {
		return "", false, Failure("invalid_target_url")
	}
	parsed, err := parseURL(value)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil || parsed.Fragment != "" || parsed.RawFragment != "" {
		return "", false, Failure("invalid_target_url")
	}
	if len(config.Allow) > 0 && !slices.Contains(config.Allow, origin(parsed)) {
		return "", false, Failure("target_url_not_allowed")
	}
	if address, err := netip.ParseAddr(parsed.Hostname()); err == nil && metadataAddress(address) {
		return "", false, Failure("target_url_not_allowed")
	}

	return href(parsed), true, nil
}

// metadataAddress reports whether an address is a link-local or cloud metadata address, IPv4-mapped forms included.
func metadataAddress(address netip.Addr) bool {
	address = address.Unmap()
	for _, prefix := range metadataRanges {
		if prefix.Contains(address) {
			return true
		}
	}

	return false
}

// refuseMetadata runs before every connection of the guarded client, after the name is resolved.
func refuseMetadata(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return Failure("target_url_not_allowed")
	}
	parsed, err := netip.ParseAddr(host)
	if err != nil || metadataAddress(parsed) {
		return Failure("target_url_not_allowed")
	}

	return nil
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
