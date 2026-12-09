#!/usr/bin/env bash
# Runs every ci/clients/*.sh (except this file) against the PR's own server build.
# To add a client, add one file here that takes <server entry> <port> and exits non-zero on failure.
set -euo pipefail

export EXPECTED_TOOLS=30

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
entry="${GITHUB_WORKSPACE:-$(cd "$here/../.." && pwd)}/server/dist/cli.js"
[ -f "$entry" ] || { echo "missing $entry (run npm run build)" >&2; exit 1; }

port=$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")

failed=()
for script in "$here"/*.sh; do
  [ "$(basename "$script")" = "run.sh" ] && continue
  name=$(basename "$script" .sh)
  echo "::group::$name"
  if bash "$script" "$entry" "$port"; then
    echo "PASS $name"
  else
    echo "FAIL $name"
    failed+=("$name")
  fi
  echo "::endgroup::"
done

if [ "${#failed[@]}" -gt 0 ]; then
  echo "Failed clients: ${failed[*]}" >&2
  exit 1
fi
