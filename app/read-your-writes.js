"use strict";
// FIX 2 — READ-YOUR-WRITES (and monotonic reads) VIA LSN WAIT.
//
// The strongest, most production-grade technique. After a write on the primary,
// capture the primary's WAL position (an LSN). Before reading on a replica,
// make the replica WAIT until it has REPLAYED past that LSN. Only then read.
// This guarantees you see your own write, and -- because you always wait to a
// position >= the last one you cared about -- it is monotonic too. If the
// replica cannot catch up in time (e.g. it is partitioned), FALL BACK to the
// primary, which is always current.
//
// LSNs are of type pg_lsn and compare directly with >=, so the replica check is
// just: pg_last_wal_replay_lsn() >= $writeLsn.

const { writer, replica1, replica2 } = require("./pools");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Perform a write on the primary, then read back the primary's current LSN.
// Reading the LSN AFTER COMMIT guarantees it is at or beyond our write's WAL
// record, so waiting a replica to this LSN guarantees our write is visible.
async function writeAndGetLsn(payload) {
  const client = await writer.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE counter SET n = n + 1, updated_at = now() WHERE id = 1",
    );
    await client.query("INSERT INTO events (payload) VALUES ($1)", [payload]);
    await client.query("COMMIT");
    const { rows } = await client.query("SELECT pg_current_wal_lsn() AS lsn");
    return rows[0].lsn; // e.g. "0/1A2B3C4"
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

// Wait until a replica has replayed up to (or past) the given LSN.
// Returns true if it caught up, false on timeout.
async function waitForReplica(pool, lsn, timeoutMs = 5000, pollMs = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { rows } = await pool.query(
      "SELECT pg_last_wal_replay_lsn() >= $1::pg_lsn AS caught_up",
      [lsn],
    );
    if (rows[0].caught_up) return true;
    await sleep(pollMs);
  }
  return false;
}

// Read the counter with a read-your-writes guarantee against a target replica,
// falling back to the primary if the replica cannot catch up in time.
async function consistentRead(replicaPool, replicaName, writeLsn) {
  const t0 = Date.now();
  const caughtUp = await waitForReplica(replicaPool, writeLsn);
  if (!caughtUp) {
    const { rows } = await writer.query("SELECT n FROM counter WHERE id = 1");
    return {
      n: Number(rows[0].n),
      source: "primary (fallback)",
      waitedMs: Date.now() - t0,
    };
  }
  const { rows } = await replicaPool.query(
    "SELECT n FROM counter WHERE id = 1",
  );
  return {
    n: Number(rows[0].n),
    source: replicaName,
    waitedMs: Date.now() - t0,
  };
}

async function main() {
  console.log(
    "Read-your-writes: write on primary, then read it back from a replica safely.\n",
  );
  let highWater = -1;
  for (let i = 1; i <= 1000; i++) {
    const writeLsn = await writeAndGetLsn(`event #${i}`);
    // Alternate target replicas on purpose -- LSN wait keeps it correct anyway.
    const target =
      i % 2 === 0
        ? { pool: replica1, name: "replica-1" }
        : { pool: replica2, name: "replica-2" };

    const { n, source, waitedMs } = await consistentRead(
      target.pool,
      target.name,
      writeLsn,
    );
    const violation =
      n < highWater ? "  <-- VIOLATION (should never happen)" : "";
    highWater = Math.max(highWater, n);
    console.log(
      `write #${String(i).padStart(4)} lsn=${writeLsn}  ->  read n=${String(n).padStart(6)} ` +
        `from ${source} (waited ${waitedMs}ms)${violation}`,
    );
    await sleep(200);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
