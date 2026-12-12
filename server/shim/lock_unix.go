//go:build !windows

package main

import (
	"os"
	"syscall"
)

// tryLock takes an exclusive non-blocking flock on f. It reports false, nil when another
// process holds the lock, and any other error as is.
func tryLock(f *os.File) (bool, error) {
	err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	if err == nil {
		return true, nil
	}
	if err == syscall.EWOULDBLOCK {
		return false, nil
	}
	return false, err
}
