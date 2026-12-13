//go:build windows

package main

import (
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// installKeepsLinks: the Windows install copies a contained relative symlink as a file.
const installKeepsLinks = false

const testToken = "test-token"

// tcpEndpoint is a loopback listener that publishes {port, token, pid} at file, as the daemon does,
// and hands Accept only connections whose first line is the endpoint_auth line.
type tcpEndpoint struct {
	net.Listener
	file string
}

func listenTestEndpoint(file string) (net.Listener, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	body, _ := json.Marshal(map[string]any{"port": l.Addr().(*net.TCPAddr).Port, "token": testToken, "pid": os.Getpid()})
	if err := os.WriteFile(file, body, 0o600); err != nil {
		l.Close()
		return nil, err
	}
	return &tcpEndpoint{l, file}, nil
}

func (e *tcpEndpoint) Accept() (net.Conn, error) {
	for {
		c, err := e.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if readAuthLine(c) {
			return c, nil
		}
		c.Close()
	}
}

func (e *tcpEndpoint) Close() error {
	os.Remove(e.file)
	return e.Listener.Close()
}

// readAuthLine consumes the first line a byte at a time (so no payload is lost to a buffer) and
// checks it is the endpoint_auth line with the test token.
func readAuthLine(c net.Conn) bool {
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	defer c.SetReadDeadline(time.Time{})
	var line []byte
	b := make([]byte, 1)
	for len(line) < 4096 {
		if _, err := io.ReadFull(c, b); err != nil {
			return false
		}
		if b[0] == '\n' {
			var m struct{ Type, Token string }
			return json.Unmarshal(line, &m) == nil && m.Type == "endpoint_auth" && m.Token == testToken
		}
		line = append(line, b[0])
	}
	return false
}

const fakeNodeName = "fakenode.exe"

func isFakeNode(arg0 string) bool { return strings.EqualFold(filepath.Base(arg0), fakeNodeName) }

// fakeNode copies the test binary to fakenode.exe: TestMain runs the fake daemon when it starts under
// that name. A shell script cannot stand in for node.exe.
func fakeNode(t *testing.T, dir string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, fakeNodeName)
	if err := os.WriteFile(p, raw, 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func mkfifo(t *testing.T, path string) {}
