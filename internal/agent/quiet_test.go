package agent

import (
	"io"
	"log"
)

// quietLog keeps the deliberate connection aborts of the fault tests out of the test output.
var quietLog = log.New(io.Discard, "", 0)
