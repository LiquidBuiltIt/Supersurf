//go:build !windows

package main

import (
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// installKeepsLinks: the POSIX install recreates a contained relative symlink.
const installKeepsLinks = true

// listenTestEndpoint listens on a Unix socket at path.
func listenTestEndpoint(path string) (net.Listener, error) { return net.Listen("unix", path) }

func isFakeNode(arg0 string) bool { return false }

// fakeNode writes a /bin/sh script that runs the fake daemon. The shim scrubs
// the daemon's env, so the script carries the test binary path itself.
func fakeNode(t *testing.T, dir string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "node")
	if err := os.WriteFile(p, []byte("#!/bin/sh\nexec '"+exe+"' __fake_daemon__ \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func mkfifo(t *testing.T, path string) {
	t.Helper()
	if err := syscall.Mkfifo(path, 0o644); err != nil {
		t.Fatal(err)
	}
}
