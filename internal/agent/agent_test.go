package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

var base = map[string]string{"PAYLOADBAY_URL": "https://payloadbay.example", "PAYLOADBAY_CRANE_TARGET": "http://localhost:3000/hook", "PAYLOADBAY_CRANE_TOKEN": token}

func with(changes map[string]string) func(string) (string, bool) {
	values := map[string]string{}
	for key, value := range base {
		values[key] = value
	}
	for key, value := range changes {
		values[key] = value
	}

	return environment(values)
}

func TestAG01ConfigurationRequiresHTTPSAnExplicitTargetAndBoundedCredentials(t *testing.T) {
	config, err := Configuration(with(nil))
	if err != nil || config.Target != "http://localhost:3000/hook" || config.Server != "https://payloadbay.example" {
		t.Fatalf("%+v %v", config, err)
	}
	for _, accepted := range []map[string]string{{"PAYLOADBAY_URL": "http://127.0.0.1:8080"}, {"PAYLOADBAY_URL": "http://[::1]:8080/"}, {"PAYLOADBAY_URL": "HTTPS://PayloadBay.Example:443"}} {
		if config, err := Configuration(with(accepted)); err != nil || strings.Contains(config.Server, ":443") || strings.HasSuffix(config.Server, "/") {
			t.Fatalf("%v: %+v %v", accepted, config, err)
		}
	}
	for change, code := range map[string]string{
		`{"PAYLOADBAY_URL":"http://public.example"}`:                   "server_https_required",
		`{"PAYLOADBAY_URL":"https://secret:password@example.test"}`:    "url_credentials_or_fragment_not_allowed",
		`{"PAYLOADBAY_URL":"https://example.test/#"}`:                  "url_credentials_or_fragment_not_allowed",
		`{"PAYLOADBAY_URL":"https://example.test/path"}`:               "server_origin_required",
		`{"PAYLOADBAY_URL":"https://example.test/?x=1"}`:               "server_origin_required",
		`{"PAYLOADBAY_URL":"not a url"}`:                               "server_url_invalid",
		`{"PAYLOADBAY_CRANE_TARGET":"file:///etc/passwd"}`:             "target_http_required",
		`{"PAYLOADBAY_CRANE_TARGET":"http://user:password@localhost"}`: "url_credentials_or_fragment_not_allowed",
		`{"PAYLOADBAY_CRANE_TOKEN":"short"}`:                           "crane_token_required",
		`{"PAYLOADBAY_CRANE_TOKEN":""}`:                                "crane_token_required",
	} {
		var values map[string]string
		_ = json.Unmarshal([]byte(change), &values)
		_, err := Configuration(with(values))
		mustFail(t, err, code)
	}
	_, err = Configuration(with(map[string]string{"PAYLOADBAY_CRANE_TOKEN": token[:40] + "\n" + token[41:]}))
	mustFail(t, err, "crane_token_required")
}

func TestAG02ConfigurationDefaultsAndBoundsTheLoopSettings(t *testing.T) {
	config, _ := Configuration(with(nil))
	if config.Timeout != 15*time.Second || config.RetryInterval != time.Second || config.MaxBackoff != 10*time.Second || config.Grace != 10*time.Second {
		t.Fatalf("%+v", config)
	}
	if config, _ := Configuration(with(map[string]string{"PAYLOADBAY_CRANE_RETRY_INTERVAL_MS": "500", "PAYLOADBAY_CRANE_GRACE_MS": "0"})); config.RetryInterval != 500*time.Millisecond || config.Grace != 0 {
		t.Fatalf("%+v", config)
	}
	for _, bad := range []map[string]string{{"PAYLOADBAY_CRANE_RETRY_INTERVAL_MS": "10"}, {"PAYLOADBAY_CRANE_RETRY_INTERVAL_MS": "10001"}, {"PAYLOADBAY_CRANE_MAX_BACKOFF_MS": "10001"}, {"PAYLOADBAY_CRANE_TIMEOUT_MS": "abc"}, {"PAYLOADBAY_CRANE_MAX_BACKOFF_MS": "-1"}, {"PAYLOADBAY_CRANE_GRACE_MS": "999999999"}, {"PAYLOADBAY_CRANE_TIMEOUT_MS": "1.5e3"}, {"PAYLOADBAY_CRANE_TIMEOUT_MS": "+2000"}} {
		_, err := Configuration(with(bad))
		if err == nil || !strings.HasSuffix(err.Error(), "_out_of_range") {
			t.Fatalf("%v: %v", bad, err)
		}
	}
}

// fixture is a Core that always hands out the same envelope and a receiver that answers 503 or redirects.
type fixture struct {
	mu            sync.Mutex
	envelope      map[string]any
	reports       []string
	redirects     int
	receiverCalls func() []call
}

func newFixture(t *testing.T, options map[string]bool) (*fixture, Config) {
	f := &fixture{envelope: map[string]any{"id": uuid(), "idempotencyKey": strings.Repeat("a", 64), "leaseToken": "synthetic-durable-lease-token", "leaseExpiresAt": time.Now().Add(30 * time.Second).UTC().Format(time.RFC3339Nano), "method": "POST", "bodyBase64": base64.StdEncoding.EncodeToString([]byte{0, 255, 42, 10}), "headers": map[string]any{"content-type": "application/octet-stream", "host": "untrusted.example", "x-payloadbay-delivery-id": "forged"}, "target": "http://untrusted.example"}}
	local := newReceiver(t, func(w http.ResponseWriter, r *http.Request, _ int) {
		if r.URL.Path == "/redirected" {
			f.mu.Lock()
			f.redirects++
			f.mu.Unlock()
		}
		if options["redirect"] {
			w.Header().Set("Location", "/redirected")
			w.WriteHeader(302)
			return
		}
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(503)
		_, _ = io.WriteString(w, "synthetic receiver unavailable")
	})
	c := newCore(t)
	c.server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/crane/connect" {
			if options["denied"] {
				w.WriteHeader(403)
				return
			}
			w.WriteHeader(200)
			_, _ = io.WriteString(w, `{"type":"hello","heartbeatMs":1000}`+"\n")
			if !options["idle"] {
				f.mu.Lock()
				line := map[string]any{"type": "http"}
				for key, value := range f.envelope {
					line[key] = value
				}
				body, _ := json.Marshal(line)
				f.mu.Unlock()
				_, _ = w.Write(append(body, '\n'))
			}
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		raw, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		f.reports = append(f.reports, string(raw))
		f.mu.Unlock()
		if options["dropAck"] {
			panic(http.ErrAbortHandler)
		}
		w.WriteHeader(204)
	})
	config, err := Configuration(environment(map[string]string{"PAYLOADBAY_URL": c.url(), "PAYLOADBAY_CRANE_TARGET": local.url("/webhook"), "PAYLOADBAY_CRANE_TOKEN": token}))
	if err != nil {
		t.Fatal(err)
	}
	f.receiverCalls = local.recorded

	return f, config
}

func (f *fixture) calls() []call { return f.receiverCalls() }

func (f *fixture) set(changes map[string]any) {
	f.mu.Lock()
	for key, value := range changes {
		f.envelope[key] = value
	}
	f.mu.Unlock()
}

func (f *fixture) results() []map[string]any {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []map[string]any
	for _, raw := range f.reports {
		var report map[string]any
		_ = json.Unmarshal([]byte(raw), &report)
		out = append(out, report)
	}

	return out
}

func TestAG03OutboundDeliveryUsesTheOperatorTargetExactBytesAndAStableIdentity(t *testing.T) {
	f, config := newFixture(t, nil)
	if result, err := runOnce(context.Background(), config); err != nil || result.State != "reported" {
		t.Fatalf("%+v %v", result, err)
	}
	calls := f.calls()
	if len(calls) != 1 || !bytes.Equal(calls[0].Body, []byte{0, 255, 42, 10}) || calls[0].Headers.Get("X-Payloadbay-Delivery-Id") == "forged" || calls[0].Headers.Get("Host") == "untrusted.example" || calls[0].URL != "/webhook" {
		t.Fatalf("%+v", calls)
	}
	report := f.results()[0]
	result := report["result"].(map[string]any)
	if report["leaseToken"] != "synthetic-durable-lease-token" || result["status"] != 503.0 || string(decode(t, result["bodyBase64"])) != "synthetic receiver unavailable" {
		t.Fatalf("%+v", report)
	}
}

func TestAG04LocalRedirectsAreReportedWithoutBeingFollowed(t *testing.T) {
	f, config := newFixture(t, map[string]bool{"redirect": true})
	if result, err := runOnce(context.Background(), config); err != nil || result.Status != 302 || f.redirects != 0 {
		t.Fatalf("%+v %v", result, err)
	}
}

func TestAG05AnAcknowledgementThatNeverGetsThroughIsRetriedUntilTheLeaseEnds(t *testing.T) {
	f, config := newFixture(t, map[string]bool{"dropAck": true})
	f.set(map[string]any{"leaseExpiresAt": time.Now().Add(2500 * time.Millisecond).UTC().Format(time.RFC3339Nano)})
	_, err := runOnce(context.Background(), config)
	mustFail(t, err, "acknowledgement_not_committed")
	if len(f.calls()) != 1 {
		t.Fatal("the receiver is called once, only the report is retried")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.reports) < 2 {
		t.Fatal("the report was not retried")
	}
	for _, report := range f.reports {
		if report != f.reports[0] {
			t.Fatal("every retry carries the identical report")
		}
	}
}

func TestAG06ExpiredAndMalformedDeliveriesNeverReachTheReceiver(t *testing.T) {
	for _, invalid := range []map[string]any{{"leaseExpiresAt": time.Unix(0, 0).UTC().Format(time.RFC3339Nano)}, {"leaseExpiresAt": "soon"}, {"bodyBase64": "malformed!"}, {"method": "CONNECT"}, {"method": "GET"}, {"headers": map[string]any{"test": "bad\r\nvalue"}}, {"headers": map[string]any{"test": strings.Repeat("a", 16385)}}} {
		f, config := newFixture(t, nil)
		f.set(invalid)
		_, err := runOnce(context.Background(), config)
		mustFail(t, err, "")
		results := f.results()
		_, expired := invalid["leaseExpiresAt"]
		if len(f.calls()) != 0 || (expired && invalid["leaseExpiresAt"] != "soon" && len(results) != 0) || (!expired && (len(results) != 1 || results[0]["result"].(map[string]any)["networkError"] != "local_delivery_failed")) {
			t.Fatalf("%v: %+v", invalid, results)
		}
	}
}

func TestAG07IdleAndRevokedCredentialsCannotTriggerALocalRequest(t *testing.T) {
	f, config := newFixture(t, map[string]bool{"idle": true})
	if result, err := runOnce(context.Background(), config); err != nil || result.State != "idle" || len(f.calls()) != 0 {
		t.Fatalf("%+v %v", result, err)
	}
	f, config = newFixture(t, map[string]bool{"denied": true})
	_, err := runOnce(context.Background(), config)
	if !errors.Is(err, ErrAuthorizationDenied) || len(f.calls()) != 0 {
		t.Fatal(err)
	}
}

func TestAG08BackoffGrowsExponentiallyIsJitteredAndNeverExceedsTheCap(t *testing.T) {
	high := func() float64 { return 0.999 }
	for _, check := range []struct {
		attempt int
		want    time.Duration
	}{{1, 999 * time.Millisecond}, {3, 3996 * time.Millisecond}, {20, 29970 * time.Millisecond}, {200, 29970 * time.Millisecond}} {
		if got := Backoff(check.attempt, time.Second, 30*time.Second, high).Round(time.Millisecond); got != check.want {
			t.Fatalf("attempt %d: %v", check.attempt, got)
		}
	}
	if Backoff(5, time.Second, 30*time.Second, func() float64 { return 0 }) != 0 || Backoff(0, time.Second, 30*time.Second, high) >= time.Second {
		t.Fatal("jitter bounds")
	}
}

func TestAG09TheLoopReconnectsWithBackoffAfterTransportFailures(t *testing.T) {
	var delays []time.Duration
	calls := 0
	stop, cancel := context.WithCancel(context.Background())
	err := RunLoop(stop, Config{RetryInterval: time.Second, MaxBackoff: 4 * time.Second, Grace: time.Millisecond}, LoopOptions{
		Connect: func(_ context.Context, _ Config, connected func(), _ func(map[string]any)) error {
			calls++
			if calls == 4 {
				// An opened stream resets the backoff.
				connected()
			}
			if calls == 6 {
				cancel()
				return ErrCancelled
			}
			return Failure("connect_unavailable")
		},
		Sleep: func(_ context.Context, d time.Duration) { delays = append(delays, d) },
	})
	if err != nil || calls != 6 || len(delays) != 5 || delays[0] >= time.Second || delays[1] >= 2*time.Second || delays[2] >= 4*time.Second || delays[3] >= time.Second || delays[4] >= 2*time.Second {
		t.Fatalf("%v calls %d delays %v", err, calls, delays)
	}
}

func TestAG10AStopBeforeTheLoopStartsReturnsWithoutConnecting(t *testing.T) {
	stop, cancel := context.WithCancel(context.Background())
	cancel()
	err := RunLoop(stop, Config{}, LoopOptions{Connect: func(context.Context, Config, func(), func(map[string]any)) error {
		t.Fatal("connected")
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
}

func TestAG11QueuedDeliveriesArePushedOverOneConnectionAndDeliveredInParallel(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, slowOK(400*time.Millisecond))
	for range 3 {
		c.enqueue(nil)
	}
	started := time.Now()
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return c.ackCount() == 3 }, 8*time.Second)
	elapsed := time.Since(started)
	if err := running.finish(t); err != nil || len(local.recorded()) != 3 || running.count("delivery_reported") != 3 {
		t.Fatalf("%v", err)
	}
	if _, connects, _, _ := c.snapshot(); connects != 1 || elapsed > 1100*time.Millisecond {
		t.Fatalf("connects %d, %v for three 400 ms deliveries", connects, elapsed)
	}
	// A delivery queued while connected is pushed at once, without waiting for any interval.
	running = startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return running.has("connected") }, 8*time.Second)
	queued := time.Now()
	c.enqueue(nil)
	until(t, func() bool { return len(local.recorded()) == 4 }, 8*time.Second)
	if waited := time.Since(queued); waited > 150*time.Millisecond {
		t.Fatalf("push took %v", waited)
	}
	_ = running.finish(t)
}

func TestAG12AnUnreachableCoreIsRetriedUntilStopped(t *testing.T) {
	config := Config{Server: "http://127.0.0.1:9", Target: "http://127.0.0.1:9/", Token: token, Timeout: time.Second, RetryInterval: 250 * time.Millisecond, MaxBackoff: time.Second, Grace: 100 * time.Millisecond}
	running := startLoop(config, LoopOptions{})
	time.Sleep(700 * time.Millisecond)
	if err := running.finish(t); err != nil || !running.has("transport_unavailable") {
		t.Fatal(err)
	}
}

func TestAG13ADeliveryThatOutlastsTheGracePeriodIsCancelledAndNeverReported(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, slowOK(2500*time.Millisecond))
	c.enqueue(nil)
	config := settings(t, c, local, nil)
	config.Grace = 100 * time.Millisecond
	started := time.Now()
	running := startLoop(config, LoopOptions{})
	until(t, func() bool { return len(local.recorded()) == 1 }, 8*time.Second)
	if err := running.finish(t); err != nil || time.Since(started) > 2*time.Second || c.ackCount() != 0 {
		t.Fatalf("%v acks %d", err, c.ackCount())
	}
}

func TestAG14AStreamThatGoesSilentIsDroppedAndReconnected(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	// The first connection says hello and then never sends another byte, like a half-open TCP connection.
	c.addFault("connect", func(w http.ResponseWriter, r *http.Request) string {
		w.WriteHeader(200)
		_, _ = io.WriteString(w, `{"type":"hello","heartbeatMs":100}`+"\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return answered
	})
	c.enqueue(nil)
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return c.ackCount() == 1 }, 8*time.Second)
	if err := running.finish(t); err != nil || !running.has("connection_lost") {
		t.Fatal(err)
	}
}
