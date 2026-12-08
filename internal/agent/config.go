// Package agent is the Payload Bay Crane: it keeps a permanent outbound HTTPS tunnel to Payload Bay, replays every
// webhook delivery pushed down it to a private local receiver and reports the receiver's answer back.
package agent

import (
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// Failure is an error identified by a stable code, such as "crane_authorization_denied". Messages never carry the
// token, the target or payload bytes, so they are safe to log.
type Failure string

func (f Failure) Error() string { return string(f) }

// Codes the caller acts on.
const (
	ErrAuthorizationDenied Failure = "crane_authorization_denied"
	ErrCancelled           Failure = "cancelled"
)

// Config is the validated environment of one Crane.
type Config struct {
	Server        string   // Core origin, such as https://payloadbay.example
	Target        string   // the private receiver URL for deliveries that carry none; empty when every target sets its own
	Allow         []string // origins a target URL from Core must match; empty allows every origin
	Token         string
	Timeout       time.Duration // longest wait for the receiver
	RetryInterval time.Duration // first reconnect backoff after the tunnel drops
	MaxBackoff    time.Duration // cap on the reconnect backoff
	Grace         time.Duration // how long a delivery in flight may finish after a stop
}

var digits = regexp.MustCompile(`^[0-9]+$`)

// Configuration reads and validates the PAYLOADBAY_* settings. lookup is os.LookupEnv or a map in tests.
func Configuration(lookup func(string) (string, bool)) (Config, error) {
	get := func(name string) string { value, _ := lookup(name); return value }
	server, err := parseURL(get("PAYLOADBAY_URL"))
	if err != nil {
		return Config{}, Failure("server_url_invalid")
	}
	// The target is optional: a Crane that serves several targets gets each target's local URL from Core.
	var target *url.URL
	if raw := strings.TrimSpace(get("PAYLOADBAY_CRANE_TARGET")); raw != "" {
		if target, err = parseURL(raw); err != nil {
			return Config{}, Failure("target_http_required")
		}
	}
	host := server.Hostname()
	if server.Scheme != "https" && !(server.Scheme == "http" && (host == "127.0.0.1" || host == "::1")) {
		return Config{}, Failure("server_https_required")
	}
	if target != nil && target.Scheme != "http" && target.Scheme != "https" {
		return Config{}, Failure("target_http_required")
	}
	for _, candidate := range []*url.URL{server, target} {
		if candidate != nil && (candidate.User != nil || candidate.Fragment != "" || candidate.RawFragment != "") {
			return Config{}, Failure("url_credentials_or_fragment_not_allowed")
		}
	}
	if (server.Path != "" && server.Path != "/") || server.RawQuery != "" || server.ForceQuery {
		return Config{}, Failure("server_origin_required")
	}
	token := get("PAYLOADBAY_CRANE_TOKEN")
	if len(token) < 32 || len(token) > 4096 || strings.ContainsAny(token, "\r\n") {
		return Config{}, Failure("crane_token_required")
	}
	config := Config{Server: origin(server), Token: token}
	if target != nil {
		config.Target = href(target)
	}
	if raw := strings.TrimSpace(get("PAYLOADBAY_CRANE_ALLOW")); raw != "" {
		for _, entry := range strings.Split(raw, ",") {
			allowed, err := parseURL(entry)
			if err != nil || (allowed.Scheme != "http" && allowed.Scheme != "https") || allowed.User != nil || allowed.Fragment != "" || (allowed.Path != "" && allowed.Path != "/") || allowed.RawQuery != "" {
				return Config{}, Failure("payloadbay_crane_allow_invalid")
			}
			config.Allow = append(config.Allow, origin(allowed))
		}
	}
	for _, setting := range []struct {
		name                       string
		into                       *time.Duration
		fallback, minimum, maximum int
	}{
		{"PAYLOADBAY_CRANE_TIMEOUT_MS", &config.Timeout, 15000, 1000, 60000},
		{"PAYLOADBAY_CRANE_RETRY_INTERVAL_MS", &config.RetryInterval, 1000, 250, 10000},
		{"PAYLOADBAY_CRANE_MAX_BACKOFF_MS", &config.MaxBackoff, 10000, 1000, 10000},
		{"PAYLOADBAY_CRANE_GRACE_MS", &config.Grace, 10000, 0, 120000},
	} {
		value := setting.fallback
		if raw := get(setting.name); raw != "" {
			parsed, err := strconv.Atoi(raw)
			if !digits.MatchString(raw) || err != nil || parsed < setting.minimum || parsed > setting.maximum {
				return Config{}, Failure(strings.ToLower(setting.name) + "_out_of_range")
			}
			value = parsed
		}
		*setting.into = time.Duration(value) * time.Millisecond
	}

	return config, nil
}

// parseURL accepts only absolute URLs with a host, like the WHATWG URL parser the JavaScript Crane used.
func parseURL(raw string) (*url.URL, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.Opaque != "" {
		return nil, Failure("url_invalid")
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	if strings.Contains(raw, "#") && parsed.Fragment == "" {
		// An empty fragment ("https://host/#") still counts as a fragment.
		parsed.Fragment = "#"
	}

	return parsed, nil
}

// origin is scheme://host[:port] in lower case, without the default port.
func origin(u *url.URL) string {
	host := strings.ToLower(u.Host)
	if (u.Scheme == "https" && strings.HasSuffix(host, ":443")) || (u.Scheme == "http" && strings.HasSuffix(host, ":80")) {
		host = host[:strings.LastIndex(host, ":")]
	}

	return u.Scheme + "://" + host
}

func href(u *url.URL) string {
	normalized := *u
	normalized.Host = strings.ToLower(normalized.Host)
	if normalized.Path == "" {
		normalized.Path = "/"
	}

	return normalized.String()
}
