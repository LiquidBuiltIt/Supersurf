//go:build !windows

package main

import "strings"

var spawnEnvKeep = []string{
	"HOME", "USER", "LOGNAME", "PATH", "LANG", "TMPDIR", "SHELL",
	"DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME",
	"XDG_DATA_HOME", "XDG_CACHE_HOME", "DBUS_SESSION_BUS_ADDRESS",
}

// keepEnv reports whether a spawned daemon inherits the variable name.
func keepEnv(name string) bool {
	if strings.HasPrefix(name, "LC_") {
		return true
	}
	for _, a := range spawnEnvKeep {
		if name == a {
			return true
		}
	}
	return false
}
