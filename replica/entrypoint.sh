#!/usr/bin/env bash
# Replica bootstrap. On first boot (empty data dir) it clones the primary with
# pg_basebackup -- the SAME tool production uses to build a standby -- then
# starts as a hot standby that streams WAL continuously. On later boots the
# data dir already exists, so it just resumes streaming.
set -euo pipefail

PGDATA=${PGDATA:-/var/lib/postgresql/data/pgdata}
PRIMARY_HOST=${PRIMARY_HOST:-primary-repl}
REPL_USER=${REPL_USER:-replicator}
REPL_PASSWORD=${REPL_PASSWORD:-replpass}
REPL_SLOT=${REPL_SLOT:?REPL_SLOT must be set}

# A .pgpass lets the standby re-authenticate for ongoing streaming WITHOUT a
# password baked into primary_conninfo. This is the production-clean pattern.
PGPASS_FILE=/var/lib/postgresql/.pgpass
echo "${PRIMARY_HOST}:5432:*:${REPL_USER}:${REPL_PASSWORD}" > "$PGPASS_FILE"
chmod 0600 "$PGPASS_FILE"
chown postgres:postgres "$PGPASS_FILE"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "[replica] empty data dir -> bootstrapping from ${PRIMARY_HOST} via pg_basebackup"
  # Wait until the primary accepts TCP connections. Because the image's
  # one-time init server listens only on a local socket, a successful TCP
  # check here guarantees init (role + slots + pg_hba) has already completed.
  until pg_isready -h "$PRIMARY_HOST" -p 5432 >/dev/null 2>&1; do
    echo "[replica] waiting for primary on ${PRIMARY_HOST}:5432 ..."
    sleep 2
  done

  export PGPASSWORD="$REPL_PASSWORD"
  pg_basebackup \
    --host="$PRIMARY_HOST" \
    --port=5432 \
    --username="$REPL_USER" \
    --pgdata="$PGDATA" \
    --wal-method=stream \
    --slot="$REPL_SLOT" \
    --write-recovery-conf \
    --checkpoint=fast \
    --progress --verbose
  #   --wal-method=stream   : pull WAL in parallel during the backup (consistent clone)
  #   --slot=...            : tie this standby to its physical slot on the primary
  #   --write-recovery-conf : write primary_conninfo + create standby.signal
  #                           (standby.signal is what makes this server a REPLICA)

  chown -R postgres:postgres "$PGDATA"
  chmod 0700 "$PGDATA"
  echo "[replica] base backup complete."
fi

# Hand off to the official entrypoint. Since the data dir is now populated, it
# skips initdb and starts Postgres directly, in standby (recovery) mode.
exec docker-entrypoint.sh postgres \
  -c hot_standby=on \
  -c hot_standby_feedback=on \
  -c max_standby_streaming_delay=30s
#   hot_standby=on            : allow read queries on the replica
#   hot_standby_feedback=on   : replica tells primary which rows it still needs,
#                               so the primary won't VACUUM them away mid-query
#                               (prevents query cancellations on the replica)
#   max_standby_streaming_delay : how long a replica query may delay WAL replay
#                                 before being canceled
