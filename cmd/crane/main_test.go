package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

const token = "synthetic-crane-token-32-characters"

var binary string

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "crane-cli-")
	if err != nil {
		panic(err)
	}
	binary = filepath.Join(dir, "crane")
	if output, err := exec.Command("go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
		panic(string(output))
	}
	code := m.Run()
	_ = os.RemoveAll(dir)
	os.Exit(code)
}

func crane(env ...string) *exec.Cmd {
	command := exec.Command(binary)
	command.Env = append([]string{"PATH=" + os.Getenv("PATH")}, env...)

	return command
}

func TestCL01VersionPrintsTheStampedVersionOrDevelopment(t *testing.T) {
	for _, flag := range []string{"--version", "-v"} {
		output, err := exec.Command(binary, flag).Output()
		if err != nil || string(output) != "development\n" {
			t.Fatalf("%s: %q %v", flag, output, err)
		}
	}
	stamped := filepath.Join(t.TempDir(), "crane")
	if output, err := exec.Command("go", "build", "-ldflags", "-X main.version=1.2.3-alpha.4", "-o", stamped, ".").CombinedOutput(); err != nil {
		t.Fatal(string(output))
	}
	if output, _ := exec.Command(stamped, "--version").Output(); string(output) != "1.2.3-alpha.4\n" {
		t.Fatalf("%q", output)
	}
}

func TestCL02HelpDocumentsTheEnvironmentAndExits0WithoutAConfiguration(t *testing.T) {
	for _, flag := range []string{"--help", "-h"} {
		output, err := exec.Command(binary, flag).Output()
		if err != nil || !strings.Contains(string(output), "PAYLOADBAY_URL, PAYLOADBAY_CRANE_TARGET and PAYLOADBAY_CRANE_TOKEN") || strings.Contains(string(output), "pabc_") {
			t.Fatalf("%s: %q %v", flag, output, err)
		}
	}
}

func TestCL03WithoutAConfigurationTheCraneExits1(t *testing.T) {
	command := crane()
	var stderr bytes.Buffer
	command.Stderr = &stderr
	err := command.Run()
	if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 || !strings.Contains(stderr.String(), "Check configuration") {
		t.Fatalf("%v %q", err, stderr.String())
	}
}

// fakeCore pushes count deliveries down the tunnel, then keeps it open; claimStatus replaces the connect answer when set.
type fakeCore struct {
	mu       sync.Mutex
	handed   int
	reports  int
	received int
	server   *httptest.Server
	receiver *httptest.Server
}

func newFakeCore(t *testing.T, count int, claimStatus int, receiverDelay time.Duration) *fakeCore {
	f := &fakeCore{}
	f.receiver = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		f.mu.Lock()
		f.received++
		f.mu.Unlock()
		select {
		case <-time.After(receiverDelay):
		case <-r.Context().Done():
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/api/v1/crane/connect" {
			if claimStatus != 0 {
				w.WriteHeader(claimStatus)
				return
			}
			w.WriteHeader(200)
			_, _ = io.WriteString(w, `{"type":"hello","heartbeatMs":1000}`+"\n")
			f.mu.Lock()
			for f.handed < count {
				f.handed++
				body, _ := json.Marshal(map[string]any{"type": "http", "id": fmt.Sprintf("00000000-0000-4000-8000-%012d", f.handed), "idempotencyKey": strings.Repeat("b", 64), "leaseToken": "synthetic-durable-lease-token", "leaseExpiresAt": time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano), "method": "POST", "bodyBase64": base64.StdEncoding.EncodeToString([]byte("hello")), "headers": map[string]any{}})
				_, _ = w.Write(append(body, '\n'))
			}
			f.mu.Unlock()
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		_, _ = io.ReadAll(r.Body)
		f.mu.Lock()
		f.reports++
		f.mu.Unlock()
		w.WriteHeader(204)
	}))
	t.Cleanup(func() { f.server.Close(); f.receiver.Close() })

	return f
}

func (f *fakeCore) env(extra ...string) []string {
	return append([]string{"PAYLOADBAY_URL=" + f.server.URL, "PAYLOADBAY_CRANE_TARGET=" + f.receiver.URL + "/hook", "PAYLOADBAY_CRANE_TOKEN=" + token, "PAYLOADBAY_CRANE_RETRY_INTERVAL_MS=250"}, extra...)
}

func (f *fakeCore) counts() (int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()

	return f.received, f.reports
}

func wait(t *testing.T, condition func() bool) {
	t.Helper()
	limit := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(limit) {
			t.Fatal("timed out")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}
func (l *lockedBuffer) String() string { l.mu.Lock(); defer l.mu.Unlock(); return l.b.String() }

func TestCL04TheCommandLineDeliversDrainsOnSIGTERMAndExitsCleanly(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no SIGTERM on Windows")
	}
	f := newFakeCore(t, 1, 0, 0)
	command := crane(f.env()...)
	var output lockedBuffer
	command.Stdout, command.Stderr = &output, &output
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	wait(t, func() bool { _, reports := f.counts(); return reports == 1 })
	_ = command.Process.Signal(syscall.SIGTERM)
	if err := command.Wait(); err != nil {
		t.Fatalf("%v: %s", err, output.String())
	}
	text := output.String()
	if !strings.Contains(text, "Crane stopping") || !strings.Contains(text, "Crane stopped.") || !strings.Contains(text, "crane: delivery reported") {
		t.Fatalf("%q", text)
	}
	if strings.Contains(text, token) || strings.Contains(text, f.receiver.URL) {
		t.Fatal("logs never carry credentials or the local URL")
	}
}

func TestCL05StoppingLetsTheDeliveryInFlightFinishAndASecondSignalExitsAtOnce(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no SIGTERM on Windows")
	}
	f := newFakeCore(t, 1, 0, 400*time.Millisecond)
	command := crane(f.env("PAYLOADBAY_CRANE_GRACE_MS=5000")...)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	wait(t, func() bool { received, _ := f.counts(); return received == 1 })
	_ = command.Process.Signal(syscall.SIGTERM)
	if err := command.Wait(); err != nil {
		t.Fatal(err)
	}
	if _, reports := f.counts(); reports != 1 {
		t.Fatal("the delivery in flight was not reported before exiting")
	}

	slow := newFakeCore(t, 1, 0, 5*time.Second)
	command = crane(slow.env("PAYLOADBAY_CRANE_GRACE_MS=60000")...)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	wait(t, func() bool { received, _ := slow.counts(); return received == 1 })
	_ = command.Process.Signal(syscall.SIGTERM)
	time.Sleep(100 * time.Millisecond)
	_ = command.Process.Signal(syscall.SIGTERM)
	err := command.Wait()
	if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 130 {
		t.Fatalf("expected 130, got %v", err)
	}
}

func TestCL06ADeliveryThatOutlastsTheGracePeriodIsNeverReported(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("no SIGTERM on Windows")
	}
	f := newFakeCore(t, 1, 0, 2500*time.Millisecond)
	command := crane(f.env("PAYLOADBAY_CRANE_GRACE_MS=100")...)
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	wait(t, func() bool { received, _ := f.counts(); return received == 1 })
	started := time.Now()
	_ = command.Process.Signal(syscall.SIGTERM)
	if err := command.Wait(); err != nil {
		t.Fatal(err)
	}
	if _, reports := f.counts(); reports != 0 || time.Since(started) > 2*time.Second {
		t.Fatal("a cancelled delivery must not be reported")
	}
}

func TestCL07ARevokedCredentialExits1(t *testing.T) {
	f := newFakeCore(t, 1, 403, 0)
	command := crane(f.env()...)
	var stderr bytes.Buffer
	command.Stderr = &stderr
	err := command.Run()
	if exit, ok := err.(*exec.ExitError); !ok || exit.ExitCode() != 1 || !strings.Contains(stderr.String(), "rejected the credential") {
		t.Fatalf("%v %q", err, stderr.String())
	}
}
