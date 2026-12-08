package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"time"
)

// A line carries one request of at most 1 MiB, base64 encoded, plus headers; anything longer is not from Core.
const maximumLine = 1500000

// firstLineWait bounds the wait for the opening hello; after it, three missed heartbeats count as a dead connection.
const firstLineWait = 30 * time.Second

// streamMessage is one NDJSON line of the tunnel: "hello" opens it, "ping" is the heartbeat and "http" is a request
// to deliver, with the delivery's fields next to the type.
type streamMessage struct {
	Type        string `json:"type"`
	HeartbeatMs int    `json:"heartbeatMs"`
}

// Connect opens the permanent tunnel and calls push for every request Core sends down it, in order, until the stream
// ends, ctx is cancelled or the stream stays silent for three heartbeats. It returns ErrAuthorizationDenied when Core
// rejects the credential; any other end of the stream is an error the caller retries. connected is called once the
// stream is open.
func Connect(ctx context.Context, config Config, connected func(), push func(map[string]any)) error {
	streamContext, cancel := context.WithCancel(ctx)
	defer cancel()
	request, err := http.NewRequestWithContext(streamContext, http.MethodGet, config.Server+"/api/v1/crane/connect", nil)
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+config.Token)
	request.Header.Set("Accept", "application/x-ndjson")
	// The watchdog ends a connection that went silent, which a half-open TCP connection otherwise never does.
	watchdog := time.AfterFunc(firstLineWait, cancel)
	defer watchdog.Stop()
	response, err := streamClient.Do(request)
	if err != nil {
		return streamError(ctx, "connect_unavailable")
	}
	defer response.Body.Close()
	switch {
	case response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden:
		return ErrAuthorizationDenied
	case response.StatusCode != http.StatusOK:
		return Failure("connect_unavailable")
	}
	lines := bufio.NewScanner(response.Body)
	lines.Buffer(make([]byte, 0, 65536), maximumLine)
	silence := firstLineWait
	opened := false
	for lines.Scan() {
		watchdog.Reset(silence)
		var message streamMessage
		if err := json.Unmarshal(lines.Bytes(), &message); err != nil {
			return Failure("invalid_stream")
		}
		switch {
		case !opened:
			if message.Type != "hello" || message.HeartbeatMs < 100 || message.HeartbeatMs > 300000 {
				return Failure("invalid_stream")
			}
			opened = true
			silence = 3 * time.Duration(message.HeartbeatMs) * time.Millisecond
			watchdog.Reset(silence)
			connected()
		case message.Type == "http":
			var envelope map[string]any
			if err := json.Unmarshal(lines.Bytes(), &envelope); err != nil {
				return Failure("invalid_stream")
			}
			push(envelope)
		}
		// "ping" and types a newer Core adds only keep the connection alive.
	}

	return streamError(ctx, "connection_lost")
}

func streamError(ctx context.Context, code Failure) error {
	if ctx.Err() != nil {
		return ErrCancelled
	}

	return code
}
