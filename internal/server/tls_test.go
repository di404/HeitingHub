package server

import (
	"crypto/x509"
	"net"
	"testing"
	"time"
)

func TestPrepareLocalTLS(t *testing.T) {
	dir := t.TempDir()
	lanIP := net.ParseIP("192.168.1.42")

	first, err := prepareLocalTLS(dir, []net.IP{lanIP})
	if err != nil {
		t.Fatalf("first prepareLocalTLS failed: %v", err)
	}
	if len(first.config.Certificates) != 1 || len(first.caDER) == 0 {
		t.Fatalf("expected leaf certificate and CA DER")
	}

	ca, err := x509.ParseCertificate(first.caDER)
	if err != nil {
		t.Fatalf("parse CA: %v", err)
	}
	if !ca.IsCA {
		t.Fatalf("expected CA certificate")
	}

	leaf, err := x509.ParseCertificate(first.config.Certificates[0].Certificate[0])
	if err != nil {
		t.Fatalf("parse leaf: %v", err)
	}
	if leaf.NotAfter.Sub(leaf.NotBefore) > 398*24*time.Hour {
		t.Fatalf("leaf validity exceeds Apple 398-day limit: %v", leaf.NotAfter.Sub(leaf.NotBefore))
	}

	roots := x509.NewCertPool()
	roots.AddCert(ca)
	if _, err := leaf.Verify(x509.VerifyOptions{
		DNSName: "192.168.1.42",
		Roots:   roots,
		KeyUsages: []x509.ExtKeyUsage{
			x509.ExtKeyUsageServerAuth,
		},
	}); err != nil {
		t.Fatalf("leaf failed verification for LAN IP: %v", err)
	}

	// Second call must reuse the same persisted CA even if LAN IP changes.
	second, err := prepareLocalTLS(dir, []net.IP{net.ParseIP("10.0.0.8")})
	if err != nil {
		t.Fatalf("second prepareLocalTLS failed: %v", err)
	}
	if string(first.caDER) != string(second.caDER) {
		t.Fatalf("expected CA to be persisted and reused")
	}
}
