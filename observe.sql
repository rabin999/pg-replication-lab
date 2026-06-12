-- ===========================================================================
-- LAG OBSERVATION QUERIES
-- ===========================================================================
-- Run the PRIMARY-side query against localhost:5432.
-- Run the REPLICA-side query against localhost:5433 and localhost:5434.
-- ===========================================================================

-- ---- RUN ON PRIMARY (localhost:5432) --------------------------------------
-- One row per connected standby. Lag is shown three ways:
--   write_lag  : delay until the standby has WRITTEN the WAL
--   flush_lag  : delay until it has FLUSHED (fsync'd) the WAL to disk
--   replay_lag : delay until it has APPLIED the WAL (what readers actually see)
-- *_lsn columns are byte positions in the WAL stream; the *_bytes expression
-- shows how far behind each standby is, in bytes.
SELECT
    application_name,
    client_addr,
    state,
    sync_state,                                   -- async / sync / quorum
    pg_current_wal_lsn()                AS primary_lsn,
    replay_lsn,
    pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
    write_lag,
    flush_lag,
    replay_lag
FROM pg_stat_replication;

-- ---- RUN ON EACH REPLICA (localhost:5433, localhost:5434) ------------------
-- pg_is_in_recovery() is TRUE on a standby, FALSE on the primary.
-- The time expression is the wall-clock lag: how old the last applied
-- transaction is relative to now. This is the number you "feel" as a reader.
SELECT
    pg_is_in_recovery()                                   AS is_standby,
    pg_last_wal_receive_lsn()                             AS received_lsn,
    pg_last_wal_replay_lsn()                              AS replayed_lsn,
    pg_last_xact_replay_timestamp()                       AS last_applied_at,
    now() - pg_last_xact_replay_timestamp()               AS replay_lag_time;

-- ---- RUN ON PRIMARY: slot retention (does a partition retain WAL?) ---------
-- After you cut a replica's backplane, watch its slot's retained WAL grow.
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;
