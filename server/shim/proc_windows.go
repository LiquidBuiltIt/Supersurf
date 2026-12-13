//go:build windows

package main

import (
	"errors"
	"os/exec"
	"syscall"
)

const (
	createNewProcessGroup  = 0x00000200
	detachedProcess        = 0x00000008
	createBreakawayFromJob = 0x01000000
)

// detach starts the child outside the shim's console and, when allowed, outside its job, so it
// outlives the MCP host. startDetached retries without the breakaway flag on access denied (F3).
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNewProcessGroup | detachedProcess | createBreakawayFromJob}
}

// startDetached starts cmd. A job without JOB_OBJECT_LIMIT_BREAKAWAY_OK refuses the breakaway
// flag with access denied; the retry runs the child inside the job.
func startDetached(cmd *exec.Cmd) error {
	err := cmd.Start()
	if errors.Is(err, syscall.ERROR_ACCESS_DENIED) && cmd.SysProcAttr != nil && cmd.SysProcAttr.CreationFlags&createBreakawayFromJob != 0 {
		cmd.SysProcAttr.CreationFlags &^= createBreakawayFromJob
		err = cmd.Start()
	}
	return err
}
