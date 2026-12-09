#!/usr/bin/env bash
# Hermes loads the PR's server and discovers EXPECTED_TOOLS tools. Usage: hermes.sh <server entry> <port>
set -euo pipefail
entry=${1:?server entry path}
port=${2:?port}
: "${EXPECTED_TOOLS:?}"

home=$(mktemp -d "${TMPDIR:-/tmp}/hermes-XXXXXX")
export HOME="$home"
export HERMES_HOME="$home/hermes"
mkdir -p "$HERMES_HOME"

uv venv "$home/venv"
uv pip install --python "$home/venv/bin/python" 'hermes-agent[mcp]'

cat > "$HERMES_HOME/config.yaml" <<YAML
mcp_servers:
  supersurf:
    command: node
    args: ["$entry", "--port", "$port"]
YAML

# `hermes mcp test` exits 0 even on failure, so judge the output.
out=$(timeout 180 "$home/venv/bin/hermes" mcp test supersurf 2>&1 || true)
out=$(printf '%s\n' "$out" | sed 's/\x1b\[[0-9;]*m//g')
printf '%s\n' "$out"

grep -Fq '✓ Connected' <<<"$out" || { echo "hermes: not connected" >&2; exit 1; }
grep -Fq "Tools discovered: $EXPECTED_TOOLS" <<<"$out" || { echo "hermes: expected $EXPECTED_TOOLS tools" >&2; exit 1; }
