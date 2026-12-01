#!/usr/bin/env bash
set -euo pipefail
project_root="$(cd -- "$(dirname -- "$0")/.." && pwd)"
export PATH="$project_root/.tools:$HOME/.foundry/bin:$PATH"
node_bin="${NODE_BIN:-node}"
if ! command -v "$node_bin" >/dev/null 2>&1; then
  echo "Node 22+ is required. Set NODE_BIN=/absolute/path/to/node." >&2
  exit 1
fi
mkdir -p "$project_root/runtime"
exec 9>"$project_root/runtime/launcher.lock"
flock -n 9 || { echo 'Cancellation demo is already running.' >&2; exit 1; }
forge build --root "$project_root/contracts" --offline --quiet
exec "$node_bin" "$project_root/scripts/start.mjs"
