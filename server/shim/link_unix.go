//go:build !windows

package main

import "os"

// linkOrCopy recreates the relative symlink p (pointing at l) at t.
func linkOrCopy(l, t, p string) error { return os.Symlink(l, t) }
