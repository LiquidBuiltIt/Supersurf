//go:build !windows

package main

import (
	"os/exec"
	"syscall"
)

// detach starts the child in its own session, so it outlives the shim and its terminal.
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

// startDetached starts cmd; only the Windows body has a retry.
func startDetached(cmd *exec.Cmd) error { return cmd.Start() }
