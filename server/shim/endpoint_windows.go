//go:build windows

package main

import (
	"encoding/json"
	"net"
	"os"
	"strconv"
	"time"
)

// dialEndpoint reads the endpoint file at path ({"port","token","pid"}), dials 127.0.0.1:port and
// sends the auth line first. A timeout of 0 means none.
func dialEndpoint(path string, timeout time.Duration) (net.Conn, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var ep struct {
		Port  int    `json:"port"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(b, &ep); err != nil {
		return nil, err
	}
	// The file's pid is not checked: a stale file fails fast, because a loopback connect to a
	// closed port is refused in about 3 ms (F11).
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(ep.Port))
	var c net.Conn
	if timeout == 0 {
		c, err = net.Dial("tcp", addr)
	} else {
		c, err = net.DialTimeout("tcp", addr, timeout)
	}
	if err != nil {
		return nil, err
	}
	line, _ := json.Marshal(map[string]string{"type": "endpoint_auth", "token": ep.Token})
	if _, err := c.Write(append(line, '\n')); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}
