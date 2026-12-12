#!/bin/sh
# Container entry point. Run as:  sh scripts/docker-entrypoint.sh <command...>   (the Dockerfile does this)
#
# 1. Makes the data folder writable by the unprivileged app user, then drops root. A host that mounts a fresh disk
#    (Render does) hands it over owned by root; without this step the app could not write and /healthz would say 503.
#    If the host does not allow that, it falls back to running as root and says so in the log: working beats hardened here.
# 2. Creates the first admin from ADMIN_EMAIL / ADMIN_PASSWORD when there are no users yet (scripts/bootstrap-admin.js).
# 3. Starts the command it was given (the Dockerfile's CMD: node src/server.js), replacing this shell, so the
#    server is process 1 and receives the stop signal directly.
#
# The same script is how to run admin commands from a host shell without leaving root-owned files in the data folder:
#   sh scripts/docker-entrypoint.sh node scripts/users.js add someone@example.com approver
set -eu

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$SELF")/.."

DATA_DIR="${DATA_DIR:-/data}"
APP_UID="${APP_UID:-10001}"
APP_GID="${APP_GID:-10001}"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  # Every start, so that files created as root by mistake are handed back as well. Cheap for a few thousand documents.
  chown -R "$APP_UID:$APP_GID" "$DATA_DIR" || echo "entrypoint: could not change the owner of $DATA_DIR" >&2
  if setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups test -w "$DATA_DIR"; then
    export HOME=/home/app
    exec setpriv --reuid="$APP_UID" --regid="$APP_GID" --clear-groups sh "$SELF" "$@"
  fi
  echo "entrypoint: WARNING the app user cannot write to $DATA_DIR, so the app will run as root instead." >&2
fi

node scripts/bootstrap-admin.js
exec "$@"
