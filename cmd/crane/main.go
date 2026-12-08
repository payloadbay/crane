// Command crane delivers Payload Bay webhooks to a private local receiver. It is configured by its environment only.
package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/payloadbay/crane/internal/agent"
)

// version is stamped by the release build (-ldflags "-X main.version=..."); a checkout reports "development".
var version = "development"

const help = `crane: deliver Payload Bay webhooks to a private local receiver.

Configuration is environment only: PAYLOADBAY_URL, PAYLOADBAY_CRANE_TARGET and PAYLOADBAY_CRANE_TOKEN
are required; PAYLOADBAY_CRANE_TARGET may be left out when every target sets its local URL in Payload Bay.
See https://github.com/payloadbay/crane#configuration

Usage: crane [--help | --version]`

func main() { os.Exit(run(os.Args[1:])) }

func run(args []string) int {
	if len(args) > 0 {
		switch args[0] {
		case "--version", "-v":
			fmt.Println(version)
			return 0
		case "--help", "-h":
			fmt.Println(help)
			return 0
		}
	}
	config, err := agent.Configuration(os.LookupEnv)
	if err != nil {
		fmt.Fprintln(os.Stderr, "Crane stopped. Check configuration and destination authorization.")
		return 1
	}
	stop, cancel := context.WithCancel(context.Background())
	defer cancel()
	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	go func() {
		<-signals
		// The first signal drains the deliveries in flight; a second one exits at once.
		fmt.Println("Crane stopping after the deliveries in flight.")
		cancel()
		<-signals
		os.Exit(130)
	}()
	fmt.Println("Crane started. Target and credentials are omitted from logs.")
	err = agent.RunLoop(stop, config, agent.LoopOptions{Log: func(event string) { fmt.Println("crane: " + strings.ReplaceAll(event, "_", " ")) }})
	if errors.Is(err, agent.ErrAuthorizationDenied) {
		fmt.Fprintln(os.Stderr, "Crane stopped: Payload Bay rejected the credential.")
		return 1
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "Crane stopped. Check configuration and destination authorization.")
		return 1
	}
	fmt.Println("Crane stopped.")

	return 0
}
