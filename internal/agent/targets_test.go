package agent

import (
	"context"
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
)

func TestMT01TheTargetIsOptionalAndTheAllowListTakesOrigins(t *testing.T) {
	config, err := Configuration(with(map[string]string{"PAYLOADBAY_CRANE_TARGET": ""}))
	if err != nil || config.Target != "" || config.Allow != nil {
		t.Fatalf("%+v %v", config, err)
	}
	config, err = Configuration(with(map[string]string{"PAYLOADBAY_CRANE_ALLOW": " http://App:3000 , HTTPS://hooks.internal:443/"}))
	if err != nil || strings.Join(config.Allow, ",") != "http://app:3000,https://hooks.internal" {
		t.Fatalf("%+v %v", config, err)
	}
	for _, invalid := range []string{"ftp://app", "http://app/path", "http://user:secret@app", "http://app/?q=1", "http://app/#x", "not a url"} {
		_, err := Configuration(with(map[string]string{"PAYLOADBAY_CRANE_ALLOW": "http://ok:1," + invalid}))
		mustFail(t, err, "payloadbay_crane_allow_invalid")
	}
}

func TestMT02ADeliveryWithATargetURLFromCoreGoesThereAndReportsOnlyTheStatus(t *testing.T) {
	c := newCore(t)
	configured := newReceiver(t, nil)
	local := newReceiver(t, nil)
	config := settings(t, c, configured, nil)
	delivery := c.enqueue(map[string]any{"url": local.url("/hooks/stripe?x=1")})
	result, err := runOnce(context.Background(), config)
	if err != nil || result != (Result{State: "reported", DeliveryID: delivery["id"].(string), Status: 200}) {
		t.Fatalf("result %+v %v", result, err)
	}
	if calls := local.recorded(); len(calls) != 1 || calls[0].URL != "/hooks/stripe?x=1" {
		t.Fatalf("target got %+v", calls)
	}
	if len(configured.recorded()) != 0 {
		t.Fatal("a delivery with its own URL never reaches the configured target")
	}
	acks, _, _, _ := c.snapshot()
	want := `[{"ID":"` + delivery["id"].(string) + `","Result":{"bodyBase64":"","contentType":"","status":200}}]`
	if got, _ := json.Marshal(acks); string(got) != want {
		t.Fatalf("acks %s", got)
	}
}

func TestMT03WithoutATargetURLOrAConfiguredTargetTheDeliveryIsRefused(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	config := settings(t, c, local, map[string]string{"PAYLOADBAY_CRANE_TARGET": ""})
	delivery := c.enqueue(nil)
	_, err := runOnce(context.Background(), config)
	mustFail(t, err, "target_missing")
	acks, _, _, _ := c.snapshot()
	if len(acks) != 1 || acks[0].ID != delivery["id"] || acks[0].Result["networkError"] != "local_delivery_failed" {
		t.Fatalf("acks %+v", acks)
	}
	if len(local.recorded()) != 0 {
		t.Fatal("nothing reaches a receiver")
	}
}

func TestMT04TargetURLsFromCoreThatAreUnsafeOrNotAllowedNeverReachAReceiver(t *testing.T) {
	c := newCore(t)
	local := newReceiver(t, nil)
	config := settings(t, c, local, map[string]string{"PAYLOADBAY_CRANE_ALLOW": local.url("")})
	for url, code := range map[string]string{
		"file:///etc/passwd":                      "invalid_target_url",
		"http://user:secret@127.0.0.1/":           "invalid_target_url",
		"http://127.0.0.1/#fragment":              "invalid_target_url",
		"http://" + strings.Repeat("a", 2050):     "invalid_target_url",
		"http://other.internal:3000/hook":         "target_url_not_allowed",
		"http://169.254.169.254/latest/meta-data": "target_url_not_allowed",
	} {
		values := config
		if strings.Contains(url, "169.254") {
			values.Allow = nil
		}
		c.enqueue(map[string]any{"url": url})
		_, err := runOnce(context.Background(), values)
		mustFail(t, err, code)
	}
	c.enqueue(map[string]any{"url": 42})
	_, err := runOnce(context.Background(), config)
	mustFail(t, err, "invalid_target_url")
	if len(local.recorded()) != 0 {
		t.Fatal("no refused URL reaches a receiver")
	}
	acks, _, _, _ := c.snapshot()
	for _, ack := range acks {
		if ack.Result["networkError"] != "local_delivery_failed" {
			t.Fatalf("every refusal is reported as local_delivery_failed: %+v", acks)
		}
	}
}

func TestMT05MetadataAddressesAreRefusedAtConnectTimeIncludingMappedForms(t *testing.T) {
	for address, refused := range map[string]bool{"169.254.169.254": true, "::ffff:169.254.169.254": true, "fe80::1": true, "fd00:ec2::254": true, "127.0.0.1": false, "10.0.0.5": false, "::1": false} {
		if metadataAddress(netip.MustParseAddr(address)) != refused {
			t.Fatalf("%s refused=%v", address, !refused)
		}
	}
	if err := refuseMetadata("tcp", "169.254.169.254:80", nil); err == nil {
		t.Fatal("a resolved metadata address is refused")
	}
	if err := refuseMetadata("tcp", "no-port", nil); err == nil {
		t.Fatal("an unparsable address is refused")
	}
	if err := refuseMetadata("tcp", "127.0.0.1:80", nil); err != nil {
		t.Fatal(err)
	}
}
