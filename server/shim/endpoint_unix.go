//go:build !windows

package main

import (
	"net"
	"time"
)

// dialEndpoint connects to the daemon endpoint at path (a Unix socket). A timeout of 0 means none.
func dialEndpoint(path string, timeout time.Duration) (net.Conn, error) {
	if timeout == 0 {
		return net.Dial("unix", path)
	}
	return net.DialTimeout("unix", path, timeout)
}
