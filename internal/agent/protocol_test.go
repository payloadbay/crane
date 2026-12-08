package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

func ok(w http.ResponseWriter, _ *http.Request, _ int) {
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(200)
	_, _ = io.WriteString(w, "ok")
}

func slowOK(delay time.Duration) func(http.ResponseWriter, *http.Request, int) {
	return func(w http.ResponseWriter, r *http.Request, n int) { time.Sleep(delay); ok(w, r, n) }
}

func abort(http.ResponseWriter, *http.Request) string { panic(http.ErrAbortHandler) }

func status(code int, body string) func(http.ResponseWriter, *http.Request) string {
	return func(w http.ResponseWriter, _ *http.Request) string {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
		return answered
	}
}

func mustFail(t *testing.T, err error, code string) {
	t.Helper()
	if err == nil || (code != "" && err.Error() != code) {
		t.Fatalf("expected failure %q, got %v", code, err)
	}
}

func TestPR01PushDeliverAndAcknowledgeFollowTheCoreContract(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	config := settings(t, c, local, nil)
	delivery := c.enqueue(map[string]any{"method": "PUT", "headers": map[string]any{"content-type": "application/octet-stream", "host": "evil.example"}, "bodyBase64": base64.StdEncoding.EncodeToString([]byte{0, 255, 1})})
	result, err := runOnce(context.Background(), config)
	if err != nil || result != (Result{State: "reported", DeliveryID: delivery["id"].(string), Status: 200}) {
		t.Fatalf("result %+v %v", result, err)
	}
	calls := local.recorded()
	if len(calls) != 1 || calls[0].Method != "PUT" || calls[0].URL != "/webhook" || !bytes.Equal(calls[0].Body, []byte{0, 255, 1}) {
		t.Fatalf("receiver got %+v", calls)
	}
	if calls[0].Headers.Get("X-Payloadbay-Delivery-Id") != delivery["idempotencyKey"] {
		t.Fatal("the delivery identity header is the idempotency key")
	}
	if calls[0].Headers.Get("Host") == "evil.example" || calls[0].Headers.Get("User-Agent") != "" {
		t.Fatal("the receiver must get only the original headers, never a forged host or a Go user agent")
	}
	acks, _, _, _ := c.snapshot()
	want := `[{"ID":"` + delivery["id"].(string) + `","Result":{"bodyBase64":"b2s=","contentType":"text/plain","status":200}}]`
	if got, _ := json.Marshal(acks); string(got) != want {
		t.Fatalf("acks %s", got)
	}
	if result, err := runOnce(context.Background(), config); err != nil || result.State != "idle" {
		t.Fatalf("idle %+v %v", result, err)
	}
	if _, _, _, seen := c.snapshot(); time.Since(seen) > 2*time.Second {
		t.Fatal("an open stream is what keeps the Crane connected")
	}
}

func TestPR02AReceiverThatIsDownIsAcknowledgedAsLocalDeliveryFailed(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	config := settings(t, c, local, nil)
	local.close()
	delivery := c.enqueue(nil)
	if result, err := runOnce(context.Background(), config); err != nil || result.State != "reported" || result.Status != 0 {
		t.Fatalf("%+v %v", result, err)
	}
	acks, _, _, _ := c.snapshot()
	if len(acks) != 1 || acks[0].ID != delivery["id"] || acks[0].Result["networkError"] != "local_delivery_failed" || len(acks[0].Result) != 1 {
		t.Fatalf("acks %+v", acks)
	}
}

func TestPR03AReceiverErrorStatusIsReportedVerbatim(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, func(w http.ResponseWriter, _ *http.Request, _ int) { w.WriteHeader(429) })
	c.enqueue(nil)
	result, err := runOnce(context.Background(), settings(t, c, local, nil))
	acks, _, _, _ := c.snapshot()
	if err != nil || result.Status != 429 || acks[0].Result["status"] != 429.0 {
		t.Fatalf("%+v %v %+v", result, err, acks)
	}
}

func TestPR04ADroppedConnectionMidAcknowledgementIsRetriedWithTheIdenticalReport(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	for range 2 {
		c.addFault("complete", func(http.ResponseWriter, *http.Request) string { return commitThenDrop })
	}
	delivery := c.enqueue(nil)
	if result, err := runOnce(context.Background(), settings(t, c, local, nil)); err != nil || result.State != "reported" {
		t.Fatalf("%+v %v", result, err)
	}
	acks, _, _, _ := c.snapshot()
	if len(local.recorded()) != 1 || len(acks) != 3 || acks[0].ID != delivery["id"] {
		t.Fatalf("receiver %d acks %d", len(local.recorded()), len(acks))
	}
	for _, a := range acks {
		if fmt.Sprint(a.Result) != fmt.Sprint(acks[0].Result) {
			t.Fatal("every retry carries the identical report")
		}
	}
}

func TestPR05AConnectionLostBeforeCoreReadsTheAcknowledgementIsRetried(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	for range 2 {
		c.addFault("complete", abort)
	}
	c.enqueue(nil)
	if result, err := runOnce(context.Background(), settings(t, c, local, nil)); err != nil || result.State != "reported" {
		t.Fatalf("%+v %v", result, err)
	}
	if len(local.recorded()) != 1 || c.ackCount() != 1 {
		t.Fatal("the receiver is called once and the report committed once")
	}
}

func TestPR06Core5xxIsRetriedAndA409StaleLeaseIsFinal(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	c.addFault("complete", status(503, ""))
	c.enqueue(nil)
	if result, err := runOnce(context.Background(), settings(t, c, local, nil)); err != nil || result.State != "reported" || c.ackCount() != 1 {
		t.Fatalf("%+v %v", result, err)
	}

	stale := newCore(t)
	late := newReceiver(t, func(w http.ResponseWriter, _ *http.Request, _ int) {
		stale.expireLeases()
		w.WriteHeader(200)
		_, _ = io.WriteString(w, "late")
	})
	stale.enqueue(nil)
	if result, err := runOnce(context.Background(), settings(t, stale, late, nil)); err != nil || result.State != "lease_lost" || stale.ackCount() != 0 {
		t.Fatalf("the lease expired while the receiver worked: %+v %v", result, err)
	}
}

func TestPR07AfterALeaseExpiryTheSameLogicalDeliveryArrivesAgainWithTheSameIdentity(t *testing.T) {
	var c *core
	local := newReceiver(t, func(w http.ResponseWriter, r *http.Request, count int) {
		if count == 1 {
			c.expireLeases()
		}
		ok(w, r, count)
	})
	c = newCore(t)
	first := c.enqueue(nil)
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return running.has("delivery_lease_lost") }, 8*time.Second)
	// Core's redelivery: a new execution of the same logical request, same idempotency key, fresh lease.
	second := c.enqueue(map[string]any{"idempotencyKey": first["idempotencyKey"], "leaseMs": 30000})
	until(t, func() bool { return c.ackCount() == 1 }, 8*time.Second)
	if err := running.finish(t); err != nil {
		t.Fatal(err)
	}
	acks, _, _, _ := c.snapshot()
	calls := local.recorded()
	if acks[0].ID != second["id"] || len(calls) != 2 || calls[0].Headers.Get("X-Payloadbay-Delivery-Id") != calls[1].Headers.Get("X-Payloadbay-Delivery-Id") {
		t.Fatalf("acks %+v calls %d", acks, len(calls))
	}
}

func TestPR08ARejectedCredentialStopsTheLoopAndNeverReachesTheReceiver(t *testing.T) {
	for _, code := range []int{401, 403} {
		c := newCore(t)
		local := newReceiver(t, nil)
		c.addFault("connect", status(code, `{"error":{"code":"unauthenticated","message":"Crane authentication required","correlationId":"x"}}`))
		c.enqueue(nil)
		running := startLoop(settings(t, c, local, nil), LoopOptions{})
		select {
		case err := <-running.done:
			mustFail(t, err, "crane_authorization_denied")
		case <-time.After(5 * time.Second):
			t.Fatal("the loop kept running")
		}
		if len(local.recorded()) != 0 {
			t.Fatal("the receiver was called")
		}
	}
	c := newCore(t)
	local := newReceiver(t, nil)
	c.enqueue(nil)
	wrong := settings(t, c, local, nil)
	wrong.Token = "pabc_" + strings.Repeat("f", 64)
	_, err := runOnce(context.Background(), wrong)
	mustFail(t, err, "crane_authorization_denied")
}

func TestPR09CredentialLostDuringTheAcknowledgementStopsTheCrane(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	c.addFault("complete", status(401, ""))
	c.enqueue(nil)
	_, err := runOnce(context.Background(), settings(t, c, local, nil))
	mustFail(t, err, "crane_authorization_denied")
}

func TestPR10Core5xxBacksOffWithCappedDelaysAndRecovers(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	var times []time.Time
	for range 4 {
		c.addFault("connect", func(w http.ResponseWriter, r *http.Request) string {
			times = append(times, time.Now())
			return status(503, `{"error":{"code":"internal_error","message":"x","correlationId":"y"}}`)(w, r)
		})
	}
	delivery := c.enqueue(nil)
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return c.ackCount() == 1 }, 20*time.Second)
	if err := running.finish(t); err != nil {
		t.Fatal(err)
	}
	acks, _, _, _ := c.snapshot()
	if len(times) != 4 || acks[0].ID != delivery["id"] || len(local.recorded()) != 1 || running.count("transport_unavailable") < 4 {
		t.Fatalf("times %d acks %+v", len(times), acks)
	}
	for index := 1; index < len(times); index++ {
		if gap := times[index].Sub(times[index-1]); gap > 1400*time.Millisecond {
			t.Fatalf("gap %v exceeds the configured cap", gap)
		}
	}
}

func TestPR11AConnectionDroppedMidLineLosesNothingTheCraneCanActOn(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	// Core leases the delivery, starts its line, then the connection dies: the Crane cannot know the lease token.
	c.enqueue(nil)
	c.addFault("connect", func(http.ResponseWriter, *http.Request) string { return leaseThenTruncate })
	next := c.enqueue(nil)
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return c.ackCount() == 1 }, 8*time.Second)
	if err := running.finish(t); err != nil {
		t.Fatal(err)
	}
	acks, _, _, _ := c.snapshot()
	calls := local.recorded()
	if acks[0].ID != next["id"] || len(calls) != 1 || !running.has("connection_lost") || calls[0].Headers.Get("X-Payloadbay-Delivery-Id") != next["idempotencyKey"] {
		t.Fatalf("acks %+v calls %d", acks, len(calls))
	}
}

func TestPR12CoreGoingAwayAndComingBackOnTheSameAddress(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	port := c.port
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	defer running.finish(t)
	until(t, func() bool { return running.has("connected") }, 8*time.Second)
	c.close()
	time.Sleep(900 * time.Millisecond)
	if !running.has("transport_unavailable") {
		t.Fatal("the outage was not noticed")
	}
	c.open(port)
	delivery := c.enqueue(nil)
	until(t, func() bool { return c.ackCount() == 1 }, 15*time.Second)
	if acks, _, _, _ := c.snapshot(); acks[0].ID != delivery["id"] {
		t.Fatal("wrong delivery")
	}
}

func TestPR13ShutdownWithADeliveryInFlightAndAFlakyAcknowledgementStillReportsIt(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, slowOK(300*time.Millisecond))
	c.addFault("complete", abort)
	delivery := c.enqueue(nil)
	config := settings(t, c, local, nil)
	config.Grace = 8 * time.Second
	running := startLoop(config, LoopOptions{})
	until(t, func() bool { return len(local.recorded()) == 1 }, 8*time.Second)
	if err := running.finish(t); err != nil {
		t.Fatal(err)
	}
	acks, connects, _, _ := c.snapshot()
	if len(acks) != 1 || acks[0].ID != delivery["id"] {
		t.Fatal("no acknowledgement is lost when stopping")
	}
	time.Sleep(600 * time.Millisecond)
	if _, after, _, _ := c.snapshot(); after != connects {
		t.Fatal("the Crane does not reconnect after the stop")
	}
}

func TestPR14AStopFinishesEveryDeliveryInFlightTakesNoNewWorkAndAnIdleCraneExitsPromptly(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, slowOK(300*time.Millisecond))
	c.enqueue(nil)
	c.enqueue(nil)
	config := settings(t, c, local, nil)
	config.Grace = 5 * time.Second
	running := startLoop(config, LoopOptions{})
	until(t, func() bool { return len(local.recorded()) == 2 }, 8*time.Second)
	if err := running.finish(t); err != nil {
		t.Fatal(err)
	}
	c.enqueue(nil)
	time.Sleep(300 * time.Millisecond)
	if acks, _, queued, _ := c.snapshot(); len(acks) != 2 || queued != 1 {
		t.Fatal("both deliveries in flight are reported, and work queued after the stop stays queued for another Crane")
	}

	idle := newCore(t)
	quiet := newReceiver(t, nil)
	running = startLoop(settings(t, idle, quiet, nil), LoopOptions{})
	time.Sleep(400 * time.Millisecond)
	started := time.Now()
	_ = running.finish(t)
	if time.Since(started) > 500*time.Millisecond {
		t.Fatal("an idle Crane must exit promptly")
	}
}

func TestPR15InvalidAndOversizedDeliveriesAreFailedWithinTheLease(t *testing.T) {
	cases := []map[string]any{
		{"method": "CONNECT"},
		{"method": "GET"},
		{"bodyBase64": "not base64!"},
		{"headers": map[string]any{"test": strings.Repeat("a", 16385)}},
		{"bodyBase64": base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{1}, 1048577))},
		{"idempotencyKey": "short"},
		{"headers": map[string]any{"test": "bad\r\nvalue"}},
		{"headers": map[string]any{"bad name": "value"}},
		{"headers": map[string]any{"test": 42}},
		{"headers": []any{"x"}},
	}
	for _, invalid := range cases {
		c := newCore(t)
		local := newReceiver(t, nil)
		delivery := c.enqueue(invalid)
		_, err := runOnce(context.Background(), settings(t, c, local, nil))
		mustFail(t, err, "")
		acks, _, _, _ := c.snapshot()
		if len(local.recorded()) != 0 || len(acks) != 1 || acks[0].ID != delivery["id"] || acks[0].Result["networkError"] != "local_delivery_failed" {
			t.Fatalf("%v: acks %+v", invalid, acks)
		}
	}
}

func TestPR16TheLoopFailsAnInvalidDeliveryFastAndDeliversTheNextOne(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	bad := c.enqueue(map[string]any{"method": "CONNECT"})
	good := c.enqueue(nil)
	running := startLoop(settings(t, c, local, nil), LoopOptions{})
	until(t, func() bool { return c.ackCount() == 2 }, 8*time.Second)
	if err := running.finish(t); err != nil {
		t.Fatal(err)
	}
	acks, _, _, _ := c.snapshot()
	if acks[0].ID != bad["id"] || acks[0].Result["networkError"] == nil || acks[1].ID != good["id"] || acks[1].Result["networkError"] != nil || len(local.recorded()) != 1 {
		t.Fatalf("%+v", acks)
	}
}

func TestPR17AnEnvelopeWithoutAUsableLeaseIsOnlyDropped(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	c.addFault("connect", pushRaw(`{"type":"http","id":"not-a-uuid","method":"POST"}`))
	_, err := runOnce(context.Background(), settings(t, c, local, nil))
	mustFail(t, err, "invalid_delivery")
	c.addFault("connect", pushRaw(`not json`))
	_, err = runOnce(context.Background(), settings(t, c, local, nil))
	mustFail(t, err, "invalid_stream")
	if c.ackCount() != 0 || len(local.recorded()) != 0 {
		t.Fatal("nothing may be acknowledged or delivered")
	}
}

func TestPR18CancellingADeliveryNeverReportsASuccess(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, slowOK(2*time.Second))
	c.enqueue(nil)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(300*time.Millisecond, cancel)
	_, err := runOnce(ctx, settings(t, c, local, nil))
	if !errors.Is(err, ErrCancelled) || c.ackCount() != 0 {
		t.Fatalf("%v, acks %d", err, c.ackCount())
	}
}
