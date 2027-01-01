#!/bin/sh
# Local smoke load test: throwaway database on a local Postgres, a local cinder bench server, the load
# generator against it, then teardown (the server drops its database on exit). Never talks to another host.
#
#   sh packages/bench/scripts/smoke.sh                         defaults: profile smoke, 60 s
#   DURATION=30 CONNECTIONS=500 sh packages/bench/scripts/smoke.sh
#   CINDER_BENCH_ADMIN_URL=postgres://postgres:bench@127.0.0.1:55432/postgres sh packages/bench/scripts/smoke.sh
#
# Env: CINDER_BENCH_ADMIN_URL (default postgres://localhost:5432/postgres), PORT (8787), PROFILE (smoke),
#      SCALE (1), DURATION, RAMP, CONNECTIONS, WRITE_RATE, READ_RATE, CLIENT_READ_RATE, POOL (40), OUT.
set -eu

HERE=$(cd "$(dirname "$0")/.." && pwd)
ADMIN_URL=${CINDER_BENCH_ADMIN_URL:-postgres://localhost:5432/postgres}
PORT=${PORT:-8787}
PROFILE=${PROFILE:-smoke}
SCALE=${SCALE:-1}
POOL=${POOL:-40}
WORK=$(mktemp -d "${TMPDIR:-/tmp}/cinder-bench.XXXXXX")
KEY_FILE="$WORK/server-key"
OUT=${OUT:-$WORK/result.json}
URL="http://127.0.0.1:$PORT"

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill -TERM "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$KEY_FILE"
}
trap cleanup EXIT INT TERM

cd "$HERE"
echo "machine: $(uname -sm), $(getconf _NPROCESSORS_ONLN 2>/dev/null || echo '?') cores, bun $(bun --version)"
bun src/server.ts --throwaway --admin-url "$ADMIN_URL" --port "$PORT" --pool "$POOL" --key-file "$KEY_FILE" --stats-every 10 \
  >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

i=0
until curl -fsS "$URL/healthz" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 100 ] || ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "server did not start; log:" >&2
    cat "$WORK/server.log" >&2
    exit 1
  fi
  sleep 0.2
done
while [ ! -s "$KEY_FILE" ]; do sleep 0.1; done
echo "server up at $URL (log: $WORK/server.log)"

set -- --url "$URL" --server-key-file "$KEY_FILE" --profile "$PROFILE" --scale "$SCALE"
[ -n "${DURATION:-}" ] && set -- "$@" --duration "$DURATION"
[ -n "${RAMP:-}" ] && set -- "$@" --ramp "$RAMP"
[ -n "${CONNECTIONS:-}" ] && set -- "$@" --connections "$CONNECTIONS"
[ -n "${WRITE_RATE:-}" ] && set -- "$@" --write-rate "$WRITE_RATE"
[ -n "${READ_RATE:-}" ] && set -- "$@" --read-rate "$READ_RATE"
[ -n "${CLIENT_READ_RATE:-}" ] && set -- "$@" --client-read-rate "$CLIENT_READ_RATE"

bun src/cli.ts seed --url "$URL" --server-key-file "$KEY_FILE"
# Tokens: one synthetic user per connection (the bench server accepts any token as a user id).
bun src/cli.ts run "$@" --token-module scripts/bench-token.ts --out "$OUT"
echo "server stats during the run:"
grep '"stats"' "$WORK/server.log" | tail -3 || true
echo "result: $OUT"
