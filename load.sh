#!/usr/bin/env bash
# Generates continuous write traffic on the PRIMARY so you have something to
# watch replicate. Increments the monotonic counter and appends an event each
# tick. Run it in its own terminal: ./load.sh
set -euo pipefail

PRIMARY_DSN="postgresql://app:app@localhost:5432/appdb"
INTERVAL="${1:-1}"   # seconds between writes (default 1); try ./load.sh 0.1 for heavy load

echo "Writing to primary every ${INTERVAL}s. Ctrl-C to stop."
i=0
while true; do
  i=$((i+1))
  psql "$PRIMARY_DSN" -q -c \
    "UPDATE counter SET n = n + 1, updated_at = now() WHERE id = 1;
     INSERT INTO events(payload) VALUES ('event #${i}');"
  printf "\rwrote %d events" "$i"
  sleep "$INTERVAL"
done
