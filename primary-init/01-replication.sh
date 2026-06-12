#!/usr/bin/env bash
# Runs ONCE, the first time the primary's data dir is initialized.
# The official image runs every file in /docker-entrypoint-initdb.d during a
# temporary local-only server, then restarts with the real command. So changes
# here (role, slots, pg_hba) are live by the time clients can connect over TCP.
set -euo pipefail

echo "[primary-init] creating replication role and physical slots..."
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-'EOSQL'
  -- A dedicated login role with the REPLICATION privilege. Replicas authenticate
  -- as this role to open the WAL stream. It is NOT a superuser on purpose.
  CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD 'replpass';

  -- One physical replication slot per replica. A slot makes the primary RETAIN
  -- WAL until that specific replica has consumed it -> no "WAL recycled before
  -- the replica read it" failures, even across a partition. This is the
  -- production-correct way to attach standbys.
  SELECT pg_create_physical_replication_slot('replica1_slot');
  SELECT pg_create_physical_replication_slot('replica2_slot');
EOSQL

echo "[primary-init] appending pg_hba rules for replication + app subnets..."
# pg_hba.conf is the host-based access control list. The base image does NOT
# add a 'replication' line, so we add it ourselves, scoped to the backplane
# subnet only. App connections are scoped to the client subnet only.
cat >> "$PGDATA/pg_hba.conf" <<-EOF

# --- added by primary-init ---
# Allow the replicator role to open replication connections from the backplane.
host    replication   replicator   172.28.0.0/16   scram-sha-256
# Allow normal client connections from the app network.
host    all           all          172.29.0.0/16   scram-sha-256
EOF

echo "[primary-init] done."
