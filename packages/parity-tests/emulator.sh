#!/usr/bin/env bash
# Start, stop or inspect the official Firestore emulator used by the cinder parity harness.
#
#   ./emulator.sh setup    download the emulator jar (resumable, SHA-256 verified)
#   ./emulator.sh start    start in the background (returns once the port answers, max ~55 s)
#   ./emulator.sh stop     stop it
#   ./emulator.sh status   print running / stopped
#   ./emulator.sh clear    wipe every document in the emulator
#   ./emulator.sh logs     tail the emulator log
#
# The jar version, URL and checksum come from the firebase-tools devDependency, when installed
# (optional; otherwise the pinned version below is used). The jar is kept in ./.emulator/ rather than the shared
# ~/.cache/firebase/emulators, because other firebase-tools versions on this machine delete
# jars they do not recognise from that cache. Nothing is downloaded until you run setup or start.
# Java is launched directly, so no firebase-tools process sits in between.
#
# Project id demo-docstore: demo- projects never reach Google and need no credentials.
# Host 127.0.0.1, port 8089, websocket port 9151 (override with DOCSTORE_EMULATOR_PORT and DOCSTORE_EMULATOR_WS_PORT).
# CINDER_EMULATOR_PIDFILE and CINDER_EMULATOR_LOG move the pid and log files (default in ./.emulator/).
# CINDER_EMULATOR_PROJECT and CINDER_EMULATOR_SINGLE_PROJECT (true / false) change the project id and mode.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE="$DIR/.emulator"
# A caller that starts its own emulator (the package test, on its own ports) keeps its own pid and log files, so
# stopping it never stops an emulator someone else started.
PIDFILE="${CINDER_EMULATOR_PIDFILE:-$STATE/emulator.pid}"
LOG="${CINDER_EMULATOR_LOG:-$STATE/emulator.log}"
HOST="127.0.0.1"
PORT="${DOCSTORE_EMULATOR_PORT:-8089}"
WS_PORT="${DOCSTORE_EMULATOR_WS_PORT:-9151}"
PROJECT="${CINDER_EMULATOR_PROJECT:-demo-docstore}"
# true: one project only (other project ids get a warning); scripts/with-emulators.ts turns it off.
SINGLE_PROJECT="${CINDER_EMULATOR_SINGLE_PROJECT:-true}"
INFO="$DIR/node_modules/firebase-tools/lib/emulator/downloadableEmulatorInfo.json"
# Pinned default when firebase-tools is not installed (values from firebase-tools 15.38.1). Override all three with
# CINDER_EMULATOR_JAR, CINDER_EMULATOR_URL and CINDER_EMULATOR_SHA256 to test another emulator version.
FALLBACK_JAR="${CINDER_EMULATOR_JAR:-cloud-firestore-emulator-v1.22.0.jar}"
FALLBACK_URL="${CINDER_EMULATOR_URL:-https://storage.googleapis.com/firebase-preview-drop/emulator/cloud-firestore-emulator-v1.22.0.jar}"
FALLBACK_SHA="${CINDER_EMULATOR_SHA256:-9b6498b7f62714d67f48f59b3818883cd682dbcd46b9f59511de81c97bb5166c}"
mkdir -p "$STATE"

jar_info() {
  if [ -f "$INFO" ]; then
    JAR="$(node -e "console.log(require('$INFO').firestore.downloadPathRelativeToCacheDir)")"
    URL="$(node -e "console.log(require('$INFO').firestore.remoteUrl)")"
    SHA="$(node -e "console.log(require('$INFO').firestore.expectedChecksumSHA256)")"
  else
    JAR="$FALLBACK_JAR"
    URL="$FALLBACK_URL"
    SHA="$FALLBACK_SHA"
  fi
}

is_up() {
  curl -s -m 2 "http://$HOST:$PORT/" >/dev/null 2>&1
}

pid_alive() {
  [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null
}

cmd_setup() {
  jar_info
  if [ -f "$STATE/$JAR" ] && [ "$(shasum -a 256 "$STATE/$JAR" | cut -d' ' -f1)" = "$SHA" ]; then
    return 0
  fi
  # Reuse a verified copy from the shared cache if one is there.
  local shared="$HOME/.cache/firebase/emulators/$JAR"
  if [ -f "$shared" ] && [ "$(shasum -a 256 "$shared" | cut -d' ' -f1)" = "$SHA" ]; then
    cp "$shared" "$STATE/$JAR"
    return 0
  fi
  echo "downloading $JAR (resumable) to $STATE"
  for _ in 1 2 3 4 5 6 7 8; do
    if curl -sS -L -C - --retry 3 -m 50 -o "$STATE/$JAR.part" "$URL"; then break; fi
  done
  if [ "$(shasum -a 256 "$STATE/$JAR.part" | cut -d' ' -f1)" != "$SHA" ]; then
    echo "download incomplete or checksum mismatch for $JAR.part; run setup again to resume" >&2
    exit 1
  fi
  mv "$STATE/$JAR.part" "$STATE/$JAR"
}

cmd_start() {
  if is_up; then
    echo "emulator already running on $HOST:$PORT"
    return 0
  fi
  command -v java >/dev/null 2>&1 || { echo "java not found (needs Java 11+)" >&2; exit 1; }
  cmd_setup
  jar_info
  echo "starting Firestore emulator $JAR on $HOST:$PORT, project $PROJECT"
  (
    # Never pick up real credentials.
    unset GOOGLE_APPLICATION_CREDENTIALS GOOGLE_CLOUD_PROJECT GCLOUD_PROJECT FIREBASE_TOKEN
    nohup java -Duser.language=en -jar "$STATE/$JAR" \
      --host "$HOST" --port "$PORT" --websocket_port "$WS_PORT" \
      --project_id "$PROJECT" --single_project_mode "$SINGLE_PROJECT" \
      >"$LOG" 2>&1 &
    echo $! >"$PIDFILE"
  )
  for _ in $(seq 1 55); do
    if is_up; then
      echo "emulator up on $HOST:$PORT (pid $(cat "$PIDFILE"), log $LOG)"
      return 0
    fi
    if ! pid_alive; then
      echo "emulator exited, last log lines:" >&2
      tail -n 30 "$LOG" >&2 || true
      exit 1
    fi
    sleep 1
  done
  echo "emulator not answering after 55 s; see ./emulator.sh logs" >&2
  exit 1
}

cmd_stop() {
  if pid_alive; then
    local pid
    pid="$(cat "$PIDFILE")"
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 10); do
      pid_alive || break
      sleep 1
    done
    pid_alive && kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$PIDFILE"
  echo "emulator stopped"
}

cmd_status() {
  if is_up; then
    echo "running on $HOST:$PORT (pid $(cat "$PIDFILE" 2>/dev/null || echo '?'))"
  else
    echo "stopped"
    return 1
  fi
}

cmd_clear() {
  curl -s -m 10 -X DELETE "http://$HOST:$PORT/emulator/v1/projects/$PROJECT/databases/(default)/documents" >/dev/null
  echo "emulator data cleared"
}

case "${1:-}" in
  setup) cmd_setup ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  status) cmd_status ;;
  clear) cmd_clear ;;
  logs) tail -n "${2:-80}" "$LOG" ;;
  *)
    echo "usage: $0 setup|start|stop|status|clear|logs" >&2
    exit 2
    ;;
esac
