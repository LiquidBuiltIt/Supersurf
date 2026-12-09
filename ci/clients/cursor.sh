#!/usr/bin/env bash
# Cursor CLI loads the PR's server and lists EXPECTED_TOOLS tools. Usage: cursor.sh <server entry> <port>
set -euo pipefail
entry=${1:?server entry path}
port=${2:?port}
: "${EXPECTED_TOOLS:?}"

home=$(mktemp -d "${TMPDIR:-/tmp}/cursor-XXXXXX")
export HOME="$home"
export NO_COLOR=1
export PATH="$home/.local/bin:$PATH"

curl -fsSL https://cursor.com/install | bash

proj="$home/proj"
mkdir -p "$proj/.cursor"
node -e 'console.log(JSON.stringify({mcpServers:{supersurf:{command:"node",args:[process.argv[1],"--port",process.argv[2]]}}}))' \
  "$entry" "$port" > "$proj/.cursor/mcp.json"
cd "$proj"

strip() { sed 's/\x1b\[[0-9;]*m//g'; }

timeout 120 agent mcp enable supersurf

list=$(timeout 120 agent mcp list 2>&1 | strip || true)
printf '%s\n' "$list"
grep -Fq 'supersurf: ready' <<<"$list" || { echo "cursor: supersurf is not ready" >&2; exit 1; }

tools=$(timeout 120 agent mcp list-tools supersurf 2>&1 | strip || true)
printf '%s\n' "$tools"
grep -Fq "($EXPECTED_TOOLS)" <<<"$tools" || { echo "cursor: expected $EXPECTED_TOOLS tools" >&2; exit 1; }
