"use strict";
// DEMO 1 — WATCH MONOTONIC READS BREAK.
//
// One logical session reads the counter, but naively load-balances each read
// across BOTH replicas (round-robin) -- exactly what a dumb "read pool" does.
// As long as both replicas are caught up, you see n only increase. The moment
// one replica lags behind the other (induce it with the partition command in
// the instructions), round-robin starts bouncing between a FRESH value and a
// STALE value, and the session sees n go BACKWARDS -- a monotonic read
// violation.
//
// Run the infra first (docker compose up -d). Then run this. Then, in another
// terminal, cut replica-2's backplane to create lag:
//   docker network disconnect pg-replication-lab_db_backend pg-replica-2
// Watch violations appear. Reconnect to make them stop:
//   docker network connect pg-replication-lab_db_backend pg-replica-2

const { writer, replica1, replica2 } = require("./pools");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const replicas = [
  { name: "replica-1", pool: replica1 },
  { name: "replica-2", pool: replica2 },
];

async function readN(pool) {
  const { rows } = await pool.query("SELECT n FROM counter WHERE id = 1");
  return Number(rows[0].n);
}

async function startWriter() {
  // Background writer: bump the counter forever so there is always fresh data.
  while (true) {
    try {
      await writer.query(
        "UPDATE counter SET n = n + 1, updated_at = now() WHERE id = 1",
      );
    } catch (e) {
      console.error("writer error:", e.message);
    }
    await sleep(200);
  }
}

async function startReader() {
  // highWater = the newest value this session has EVER seen. Monotonic reads
  // says we must never read something OLDER than this. If we do, it is a
  // violation.
  let highWater = -1;
  let reads = 0;
  let violations = 0;
  let rr = 0;

  while (true) {
    const target = replicas[rr++ % replicas.length];
    try {
      const n = await readN(target.pool);
      reads++;
      let flag = "";
      if (n < highWater) {
        violations++;
        flag = `  <-- VIOLATION: saw ${n} after already seeing ${highWater}`;
      }
      highWater = Math.max(highWater, n);
      console.log(
        `read #${String(reads).padStart(4)} from ${target.name}: n=${String(n).padStart(6)}` +
          `  (violations so far: ${violations})${flag}`,
      );
    } catch (e) {
      console.error(`read from ${target.name} failed:`, e.message);
    }
    await sleep(150);
  }
}

async function main() {
  console.log("Naive round-robin reader across replica-1 and replica-2.");
  console.log("Induce lag on one replica to see monotonic reads break.\n");
  startWriter(); // fire-and-forget background writer
  await startReader(); // foreground reader loop
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
