package agent

import (
	"context"
	"errors"
	"math/rand/v2"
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
	Log   func(event string)
	Run   func(context.Context, Config) (Result, error)
	Sleep func(context.Context, time.Duration)
}

// RunLoop polls Core until stop ends. Polling is the connection: every claim, idle or not, tells Core this Crane is
// connected, so an idle result waits the poll interval and a failure backs off before trying again.
//
// Stopping is graceful. A stop ends the loop after the delivery in flight (if any) has been reported; if that takes
// longer than the grace period, the delivery is cancelled without claiming success and its lease is left to expire. A
// rejected credential is permanent and ends the loop with ErrAuthorizationDenied instead of retrying.
func RunLoop(stop context.Context, config Config, options LoopOptions) error {
	if options.Log == nil {
		options.Log = func(string) {}
	}
	if options.Run == nil {
		options.Run = RunOnce
	}
	if options.Sleep == nil {
		options.Sleep = func(ctx context.Context, d time.Duration) { sleep(ctx, d) }
	}
	if stop.Err() != nil {
		return nil
	}
	hard, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-stop.Done():
			timer := time.NewTimer(config.Grace)
			defer timer.Stop()
			select {
			case <-timer.C:
				cancel()
			case <-hard.Done():
			}
		case <-hard.Done():
		}
	}()
	failures := 0
	for stop.Err() == nil {
		wait := config.PollInterval
		result, err := options.Run(hard, config)
		if err == nil {
			failures = 0
			if result.State == "reported" || result.State == "lease_lost" {
				if result.State == "reported" {
					options.Log("delivery_reported")
				} else {
					options.Log("delivery_lease_lost")
				}
				wait = 0
			}
		} else {
			if errors.Is(err, ErrAuthorizationDenied) {
				return err
			}
			if hard.Err() != nil {
				break
			}
			failures++
			wait = Backoff(failures, config.PollInterval, config.MaxBackoff, rand.Float64)
			options.Log("transport_unavailable")
		}
		if wait > 0 && stop.Err() == nil {
			options.Sleep(stop, wait)
		}
	}

	return nil
}
