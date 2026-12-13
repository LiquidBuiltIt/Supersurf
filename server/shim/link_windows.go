//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
)

// linkOrCopy copies what the relative symlink p (pointing at l) resolves to, because os.Symlink
// needs Developer Mode or admin on Windows (F10). A target that is not a regular file is skipped.
func linkOrCopy(l, t, p string) error {
	src := filepath.Join(filepath.Dir(p), l)
	info, err := os.Stat(src)
	if err != nil || !info.Mode().IsRegular() {
		fmt.Fprintf(os.Stderr, "supersurf-server: skipped link %s (target is not a regular file)\n", p)
		return nil
	}
	return copyFile(src, t, info)
}
