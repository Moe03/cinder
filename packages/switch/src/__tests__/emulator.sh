#!/usr/bin/env bash
# Private Firestore emulator for the @cinderdb/switch tests, so no other emulator you run is ever touched.
#   ./emulator.sh start | stop | status
# Host 127.0.0.1, port 8389 (CINDER_TEST_EMULATOR_PORT), project demo-switch.
# The emulator jar: CINDER_FIRESTORE_EMULATOR_JAR, else the one firebase-tools keeps in ~/.cache/firebase/emulators
# (download it once with `npx firebase-tools setup:emulators:firestore`). Needs Java 11+.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="$DIR/.emulator"
JAR_DIR="${HOME}/.cache/firebase/emulators"
PORT="${CINDER_TEST_EMULATOR_PORT:-8389}"
WS_PORT="${CINDER_TEST_EMULATOR_WS_PORT:-9389}"
PIDFILE="$STATE/emulator.pid"
LOG="$STATE/emulator.log"
mkdir -p "$STATE"

is_up() { curl -s -m 2 "http://127.0.0.1:$PORT/" >/dev/null 2>&1; }
pid_alive() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }

case "${1:-}" in
  start)
    if is_up; then echo "switch emulator already up on $PORT"; exit 0; fi
    JAR="${CINDER_FIRESTORE_EMULATOR_JAR:-$(ls "$JAR_DIR"/cloud-firestore-emulator-*.jar 2>/dev/null | sort -V | tail -1 || true)}"
    if [ -z "$JAR" ] || [ ! -f "$JAR" ]; then
      echo "no Firestore emulator jar: run 'npx firebase-tools setup:emulators:firestore' or set CINDER_FIRESTORE_EMULATOR_JAR" >&2
      exit 1
    fi
    (
      unset GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT GCLOUD_PROJECT FIREBASE_TOKEN
      nohup java -Duser.language=en -jar "$JAR" --host 127.0.0.1 --port "$PORT" --websocket_port "$WS_PORT" \
        --project_id demo-switch --single_project_mode true >"$LOG" 2>&1 &
      echo $! >"$PIDFILE"
    )
    for _ in $(seq 1 45); do
      if is_up; then echo "switch emulator up on $PORT"; exit 0; fi
      if ! pid_alive; then tail -n 20 "$LOG" >&2; exit 1; fi
      sleep 1
    done
    echo "switch emulator not answering" >&2; exit 1 ;;
  stop)
    if pid_alive; then kill -TERM "$(cat "$PIDFILE")" || true; fi
    rm -f "$PIDFILE"; echo stopped ;;
  status)
    if is_up; then echo "up on $PORT"; else echo stopped; exit 1; fi ;;
  *) echo "usage: $0 start|stop|status" >&2; exit 2 ;;
esac
