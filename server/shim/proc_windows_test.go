//go:build windows

package main

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

var (
	kernel32                  = syscall.NewLazyDLL("kernel32.dll")
	procCreateJobObjectW      = kernel32.NewProc("CreateJobObjectW")
	procAssignProcessToJobObj = kernel32.NewProc("AssignProcessToJobObject")
)

// F3: a job with no JOB_OBJECT_LIMIT_BREAKAWAY_OK refuses CREATE_BREAKAWAY_FROM_JOB with access
// denied, and startDetached must then start the child without the flag. The test process joins the
// job for the rest of the run (a process cannot leave a job); the job has no limits, so nothing else changes.
func TestStartDetachedRetriesWithoutBreakaway(t *testing.T) {
	job, _, err := procCreateJobObjectW.Call(0, 0)
	if job == 0 {
		t.Skipf("CreateJobObjectW: %v", err)
	}
	self, _ := syscall.GetCurrentProcess()
	if r, _, err := procAssignProcessToJobObj.Call(job, uintptr(self)); r == 0 {
		t.Skipf("AssignProcessToJobObject (the runner may already hold a job): %v", err)
	}

	exe, _ := os.Executable()
	cmd := exec.Command(exe, "__shim__", "--version")
	detach(cmd)
	if cmd.SysProcAttr.CreationFlags&createBreakawayFromJob == 0 {
		t.Fatal("detach must ask for breakaway first")
	}
	if err := startDetached(cmd); err != nil {
		t.Fatalf("startDetached: %v", err)
	}
	if cmd.SysProcAttr.CreationFlags&createBreakawayFromJob != 0 {
		t.Fatal("the retry must clear the breakaway flag")
	}
	cmd.Wait()
}
