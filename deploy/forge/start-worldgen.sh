#!/usr/bin/env bash
# Working directory: dedicated worker release. Storage and .env are shared with the web release.
set -euo pipefail
umask 077
test -f .env
lock_dir="$(node --env-file=.env -p 'require("node:path").dirname(require("node:path").resolve(process.env.DATABASE_PATH ?? "data/multiplyz.sqlite"))')"
export WORLDGEN_SYSTEM_LOCK=1
exec /usr/bin/flock --no-fork -n "$lock_dir/worldgen-supervisor.lock" /usr/bin/nice -n 10 node --env-file=.env --conditions=react-server --import tsx scripts/worldgen-worker.ts --daemon
