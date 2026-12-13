//go:build windows

package main

import "strings"

// Windows has no LC_*. Without SystemRoot a Node daemon fails socket and crypto init, and the
// profile, temp and PATHEXT names are what Node and Chromium read.
var spawnEnvKeep = []string{
	"SystemRoot", "SystemDrive", "windir", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
	"ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "TEMP", "TMP", "PATH", "PATHEXT", "ComSpec",
	"USERNAME", "USERDOMAIN", "HOME", "LANG",
}

// keepEnv reports whether a spawned daemon inherits the variable name. Windows names are case
// insensitive, so the compare folds case; the caller keeps the original spelling.
func keepEnv(name string) bool {
	for _, a := range spawnEnvKeep {
		if strings.EqualFold(name, a) {
			return true
		}
	}
	return false
}
