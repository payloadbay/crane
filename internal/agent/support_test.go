package agent

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

const token = "pabc_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func randomHex(n int) string {
	buffer := make([]byte, n)
	_, _ = rand.Read(buffer)

	return hex.EncodeToString(buffer)
}

func uuid() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80

	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// Fault outcomes: answered (the fault wrote the response itself), commitThenDrop (process a completion, then kill the
// connection before the response) and leaseThenTruncate (lease the next delivery on the stream, then cut its line in
// half and drop the connection).
const (
	answered          = "answered"
	commitThenDrop    = "commit-then-drop"
	leaseThenTruncate = "lease-then-truncate"
)

type fault struct {
	phase string
	run   func(w http.ResponseWriter, r *http.Request) string
}

type lease struct {
	token   string
	expires time.Time
	result  string
}

type ack struct {
	ID     string
	Result map[string]any
}

// core is a local stand-in for the Core Crane transport (payloadbay/payloadbay packages/domain/src/crane.ts and the
// two /api/v1/crane routes), spoken over a real HTTP socket:
//
//   - bearer pabc_ + 64 hex only, otherwise 401 with the {error: {code, message, correlationId}} envelope;
//   - connect: 200 with an NDJSON stream: hello, then every queued delivery as an http line with a fresh single-use
//     lease the moment it is queued, and a ping each heartbeat; a pushed delivery is never handed out again, its lease
//     just expires;
//   - complete: 204 for a live lease; an identical repeat is accepted, a different report is 409
//     delivery_result_changed, an expired, unknown or wrong lease is 409 stale_delivery, an invalid body is 400.
type core struct {
	t        *testing.T
	mu       sync.Mutex
	queue    []map[string]any
	leases   map[string]*lease
	connects int
	acks     []ack
	wake     chan struct{}
	seenAt   time.Time
	faults   []fault
	leaseFor time.Duration
	server   *http.Server
	port     int
}

func newCore(t *testing.T) *core {
	c := &core{t: t, leases: map[string]*lease{}, leaseFor: 30 * time.Second, wake: make(chan struct{})}
	c.open(0)
	t.Cleanup(c.close)

	return c
}

func (c *core) open(port int) {
	listener, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		c.t.Fatal(err)
	}
	c.mu.Lock()
	c.port = listener.Addr().(*net.TCPAddr).Port
	c.server = &http.Server{Handler: http.HandlerFunc(c.handle), ErrorLog: quietLog}
	server := c.server
	c.mu.Unlock()
	go func() { _ = server.Serve(listener) }()
}

func (c *core) close() {
	c.mu.Lock()
	server := c.server
	c.mu.Unlock()
	_ = server.Close()
}

func (c *core) url() string { return fmt.Sprintf("http://127.0.0.1:%d", c.port) }

func (c *core) enqueue(overrides map[string]any) map[string]any {
	sum := sha256.Sum256([]byte(randomHex(8)))
	delivery := map[string]any{
		"id":             uuid(),
		"idempotencyKey": hex.EncodeToString(sum[:]),
		"method":         "POST",
		"headers":        map[string]any{"content-type": "application/json", "x-payloadbay-event-id": uuid(), "x-payloadbay-attempt": "1"},
		"bodyBase64":     base64.StdEncoding.EncodeToString([]byte(`{"synthetic":true}`)),
	}
	for key, value := range overrides {
		delivery[key] = value
	}
	c.mu.Lock()
	c.queue = append(c.queue, delivery)
	close(c.wake)
	c.wake = make(chan struct{})
	c.mu.Unlock()

	return delivery
}

func (c *core) addFault(phase string, run func(w http.ResponseWriter, r *http.Request) string) {
	c.mu.Lock()
	c.faults = append(c.faults, fault{phase, run})
	c.mu.Unlock()
}

func (c *core) expireLeases() {
	c.mu.Lock()
	for _, l := range c.leases {
		l.expires = time.Time{}
	}
	c.mu.Unlock()
}

func (c *core) snapshot() (acks []ack, connects int, queued int, seenAt time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()

	return append([]ack(nil), c.acks...), c.connects, len(c.queue), c.seenAt
}

// testHeartbeat keeps the tests fast: a Crane gives up on a stream silent for three of them.
const testHeartbeat = 200 * time.Millisecond

// lease takes the next queued delivery and returns its envelope with a fresh lease, or nil when the queue is empty.
func (c *core) lease() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.queue) == 0 {
		return nil
	}
	delivery := c.queue[0]
	c.queue = c.queue[1:]
	leaseToken := randomHex(32)
	duration := c.leaseFor
	if custom, ok := delivery["leaseMs"].(int); ok {
		duration = time.Duration(custom) * time.Millisecond
	}
	expires := time.Now().Add(duration)
	c.leases[delivery["id"].(string)] = &lease{token: leaseToken, expires: expires}
	envelope := map[string]any{"type": "http"}
	for key, value := range delivery {
		if key != "leaseMs" {
			envelope[key] = value
		}
	}
	envelope["leaseToken"] = leaseToken
	if _, set := envelope["leaseExpiresAt"]; !set {
		envelope["leaseExpiresAt"] = expires.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	line, _ := json.Marshal(envelope)

	return append(line, '\n')
}

// stream serves one tunnel until the Crane disconnects or the server closes.
func (c *core) stream(w http.ResponseWriter, r *http.Request, outcome string) {
	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(200)
	flusher := w.(http.Flusher)
	_, _ = fmt.Fprintf(w, `{"type":"hello","heartbeatMs":%d}`+"\n", testHeartbeat.Milliseconds())
	flusher.Flush()
	if outcome == leaseThenTruncate {
		line := c.lease()
		_, _ = w.Write(line[:len(line)/2])
		flusher.Flush()
		time.Sleep(30 * time.Millisecond)
		panic(http.ErrAbortHandler)
	}
	ticker := time.NewTicker(testHeartbeat)
	defer ticker.Stop()
	for {
		for line := c.lease(); line != nil; line = c.lease() {
			_, _ = w.Write(line)
		}
		flusher.Flush()
		c.mu.Lock()
		wake := c.wake
		c.mu.Unlock()
		select {
		case <-wake:
		case <-ticker.C:
			c.mu.Lock()
			c.seenAt = time.Now()
			c.mu.Unlock()
			_, _ = io.WriteString(w, `{"type":"ping"}`+"\n")
		case <-r.Context().Done():
			return
		}
	}
}

// pushRaw is a fault that opens the stream and sends one line of the test's choosing, then stays connected.
func pushRaw(line string) func(http.ResponseWriter, *http.Request) string {
	return func(w http.ResponseWriter, r *http.Request) string {
		w.WriteHeader(200)
		_, _ = fmt.Fprintf(w, `{"type":"hello","heartbeatMs":%d}`+"\n%s\n", testHeartbeat.Milliseconds(), line)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		return answered
	}
}

// runOnce opens the tunnel, delivers the first request Core pushes and closes the tunnel again. It reports "idle" when
// nothing arrives within a short wait.
func runOnce(ctx context.Context, config Config) (Result, error) {
	session, cancel := context.WithCancel(ctx)
	defer cancel()
	pushed := make(chan map[string]any, 1)
	ended := make(chan error, 1)
	go func() {
		ended <- Connect(session, config, func() {}, func(envelope map[string]any) {
			select {
			case pushed <- envelope:
			default:
			}
		})
	}()
	select {
	case envelope := <-pushed:
		cancel()
		<-ended
		return Handle(ctx, config, envelope)
	case err := <-ended:
		return Result{}, err
	case <-time.After(500 * time.Millisecond):
		cancel()
		<-ended
		return Result{State: "idle"}, nil
	}
}

func (c *core) ackCount() int { acks, _, _, _ := c.snapshot(); return len(acks) }

var completePath = regexp.MustCompile(`^/api/v1/crane/deliveries/([0-9a-f-]{36})/complete$`)

func errorBody(code, message string) string {
	body, _ := json.Marshal(map[string]any{"error": map[string]any{"code": code, "message": message, "correlationId": uuid()}})

	return string(body)
}

func (c *core) handle(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	send := func(status int, body string) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
	phase := "complete"
	if strings.HasSuffix(r.URL.Path, "/connect") {
		phase = "connect"
	}
	outcome := ""
	c.mu.Lock()
	for index, candidate := range c.faults {
		if candidate.phase == phase {
			c.faults = append(c.faults[:index], c.faults[index+1:]...)
			c.mu.Unlock()
			outcome = candidate.run(w, r)
			c.mu.Lock()
			break
		}
	}
	c.mu.Unlock()
	if outcome == answered {
		return
	}
	wantMethod := http.MethodPost
	if phase == "connect" {
		wantMethod = http.MethodGet
	}
	if r.Method != wantMethod || r.Header.Get("Authorization") != "Bearer "+token {
		send(401, errorBody("unauthenticated", "Crane authentication required"))
		return
	}
	c.mu.Lock()
	c.seenAt = time.Now()
	if phase == "connect" {
		c.connects++
		c.mu.Unlock()
		c.stream(w, r, outcome)
		return
	}
	c.mu.Unlock()
	match := completePath.FindStringSubmatch(r.URL.Path)
	var input struct {
		LeaseToken string         `json:"leaseToken"`
		Result     map[string]any `json:"result"`
	}
	valid := json.Unmarshal(raw, &input) == nil && regexp.MustCompile(`^[a-f0-9]{64}$`).MatchString(input.LeaseToken) && input.Result != nil
	if valid {
		_, hasStatus := input.Result["status"].(float64)
		valid = hasStatus || input.Result["networkError"] == "local_delivery_failed"
	}
	if !valid || match == nil {
		send(400, errorBody("invalid_input", "Check the delivery result"))
		return
	}
	c.mu.Lock()
	current := c.leases[match[1]]
	if current == nil || current.token != input.LeaseToken || !current.expires.After(time.Now()) {
		c.mu.Unlock()
		send(409, errorBody("stale_delivery", "Delivery lease is no longer active"))
		return
	}
	serialized, _ := json.Marshal(input.Result)
	if current.result != "" && current.result != string(serialized) {
		c.mu.Unlock()
		send(409, errorBody("delivery_result_changed", "Delivery result was already reported"))
		return
	}
	current.result = string(serialized)
	c.acks = append(c.acks, ack{ID: match[1], Result: input.Result})
	c.mu.Unlock()
	if outcome == commitThenDrop {
		panic(http.ErrAbortHandler)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(204)
}

type call struct {
	Method, URL string
	Headers     http.Header
	Body        []byte
}

// receiver is the private application the Crane delivers to. handler may delay or fail; every request is recorded.
type receiver struct {
	mu     sync.Mutex
	calls  []call
	server *http.Server
	port   int
}

func newReceiver(t *testing.T, handler func(w http.ResponseWriter, r *http.Request, count int)) *receiver {
	if handler == nil {
		handler = func(w http.ResponseWriter, _ *http.Request, _ int) {
			w.Header().Set("Content-Type", "text/plain")
			w.WriteHeader(200)
			_, _ = io.WriteString(w, "ok")
		}
	}
	local := &receiver{}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	local.port = listener.Addr().(*net.TCPAddr).Port
	local.server = &http.Server{ErrorLog: quietLog, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		local.mu.Lock()
		local.calls = append(local.calls, call{Method: r.Method, URL: r.URL.RequestURI(), Headers: r.Header.Clone(), Body: body})
		count := len(local.calls)
		local.mu.Unlock()
		handler(w, r, count)
	})}
	go func() { _ = local.server.Serve(listener) }()
	t.Cleanup(local.close)

	return local
}

func (r *receiver) close() { _ = r.server.Close() }

func (r *receiver) recorded() []call {
	r.mu.Lock()
	defer r.mu.Unlock()

	return append([]call(nil), r.calls...)
}

func (r *receiver) url(path string) string { return fmt.Sprintf("http://127.0.0.1:%d%s", r.port, path) }

func environment(values map[string]string) func(string) (string, bool) {
	return func(name string) (string, bool) { value, ok := values[name]; return value, ok }
}

func settings(t *testing.T, c *core, local *receiver, extra map[string]string) Config {
	values := map[string]string{"PAYLOADBAY_URL": c.url(), "PAYLOADBAY_CRANE_TARGET": local.url("/webhook"), "PAYLOADBAY_CRANE_TOKEN": token, "PAYLOADBAY_CRANE_RETRY_INTERVAL_MS": "250", "PAYLOADBAY_CRANE_MAX_BACKOFF_MS": "1000"}
	for key, value := range extra {
		values[key] = value
	}
	config, err := Configuration(environment(values))
	if err != nil {
		t.Fatal(err)
	}

	return config
}

func until(t *testing.T, condition func() bool, timeout time.Duration) {
	t.Helper()
	limit := time.Now().Add(timeout)
	for !condition() {
		if time.Now().After(limit) {
			t.Fatal("timed out waiting for condition")
		}
		time.Sleep(15 * time.Millisecond)
	}
}

// loop runs RunLoop in the background and records its events.
type loop struct {
	stop   context.CancelFunc
	mu     sync.Mutex
	events []string
	done   chan error
}

func startLoop(config Config, options LoopOptions) *loop {
	ctx, cancel := context.WithCancel(context.Background())
	running := &loop{stop: cancel, done: make(chan error, 1)}
	options.Log = func(event string) {
		running.mu.Lock()
		running.events = append(running.events, event)
		running.mu.Unlock()
	}
	go func() { running.done <- RunLoop(ctx, config, options) }()

	return running
}

func (l *loop) has(event string) bool { return l.count(event) > 0 }

func (l *loop) count(event string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, candidate := range l.events {
		if candidate == event {
			n++
		}
	}

	return n
}

func (l *loop) finish(t *testing.T) error {
	t.Helper()
	l.stop()
	select {
	case err := <-l.done:
		return err
	case <-time.After(20 * time.Second):
		t.Fatal("the loop did not end")
		return nil
	}
}

func decode(t *testing.T, encoded any) []byte {
	t.Helper()
	data, err := base64.StdEncoding.DecodeString(encoded.(string))
	if err != nil {
		t.Fatal(err)
	}

	return data
}
