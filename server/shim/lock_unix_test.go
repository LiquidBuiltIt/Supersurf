//go:build !windows

package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestTryLockExclusive(t *testing.T) {
	p := filepath.Join(t.TempDir(), "spawn.lock")
	a, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	b, err := os.OpenFile(p, os.O_RDWR, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	if ok, err := tryLock(a); !ok || err != nil {
		t.Fatalf("first tryLock = %v, %v; want true, nil", ok, err)
	}
	if ok, err := tryLock(b); ok || err != nil {
		t.Fatalf("second tryLock = %v, %v; want false, nil", ok, err)
	}
	a.Close()
	if ok, err := tryLock(b); !ok || err != nil {
		t.Fatalf("tryLock after release = %v, %v; want true, nil", ok, err)
	}
}
