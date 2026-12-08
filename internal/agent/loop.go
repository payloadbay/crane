package agent

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"
)

// Backoff is exponential with full jitter, capped: attempt 1 waits up to base, attempt 2 up to twice base, and so on.
func Backoff(attempt int, base, maximum time.Duration, random func() float64) time.Duration {
	ceiling := base << max(0, min(attempt-1, 20))
	if ceiling > maximum || ceiling <= 0 {
		ceiling = maximum
	}

	return time.Duration(random() * float64(ceiling))
}

// LoopOptions replaces the parts of the loop that tests observe or speed up.
type LoopOptions struct {
	Log     func(event string)
	Connect func(ctx context.Context, config Config, connected func(), push func(map[string]any)) error
	Handle  func(context.Context, Config, map[string]any) (Result, error)
	Sleep   func(context.Context, time.Duration)
}

// RunLoop keeps the tunnel to Core open until stop ends. Every request Core pushes is delivered in its own goroutine,
// so a slow receiver never holds up the next request. When the stream drops, the loop reconnects with jittered
// backoff; a stream that opened resets the backoff.
//
// Stopping is graceful. A stop closes the tunnel, so no new work arrives, and waits for the deliveries in flight to
// be reported; whatever takes longer than the grace period is cancelled without claiming success and its lease is left
// to expire. A rejected credential is permanent and ends the loop with ErrAuthorizationDenied instead of retrying.
func RunLoop(stop context.Context, config Config, options LoopOptions) error {
	if options.Log == nil {
		options.Log = func(string) {}
	}
	if options.Connect == nil {
		options.Connect = Connect
	}
	if options.Handle == nil {
		options.Handle = Handle
	}
	if options.Sleep == nil {
		options.Sleep = func(ctx context.Context, d time.Duration) { sleep(ctx, d) }
	}
	if stop.Err() != nil {
		return nil
	}
	hard, cancel := context.WithCancel(context.Background())
	defer cancel()
	var inFlight sync.WaitGroup
	var denied sync.Once
	rejected := make(chan struct{})
	push := func(envelope map[string]any) {
		inFlight.Add(1)
		go func() {
			defer inFlight.Done()
			result, err := options.Handle(hard, config, envelope)
			switch {
			case err == nil && result.State == "reported":
				options.Log("delivery_reported")
			case err == nil:
				options.Log("delivery_lease_lost")
			case errors.Is(err, ErrAuthorizationDenied):
				denied.Do(func() { close(rejected) })
			case !errors.Is(err, ErrCancelled):
				options.Log("delivery_not_reported")
			}
		}()
	}

	session, endSession := context.WithCancel(stop)
	defer endSession()
	go func() {
		select {
		case <-rejected:
			endSession()
		case <-session.Done():
		}
	}()
	var outcome error
	failures := 0
	for session.Err() == nil {
		opened := false
		err := options.Connect(session, config, func() {
			opened = true
			failures = 0
			options.Log("connected")
		}, push)
		if errors.Is(err, ErrAuthorizationDenied) {
			outcome = err
			break
		}
		if session.Err() != nil {
			break
		}
		if opened {
			options.Log("connection_lost")
		} else {
			options.Log("transport_unavailable")
		}
		failures++
		options.Sleep(session, Backoff(failures, config.RetryInterval, config.MaxBackoff, rand.Float64))
	}
	select {
	case <-rejected:
		outcome = ErrAuthorizationDenied
	default:
	}

	// The tunnel is closed; give the deliveries in flight the grace period, then cancel what is left.
	drained := make(chan struct{})
	go func() {
		inFlight.Wait()
		close(drained)
	}()
	grace := config.Grace
	if outcome != nil {
		grace = 0
	}
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-drained:
	case <-timer.C:
		cancel()
		<-drained
	}

	return outcome
}
