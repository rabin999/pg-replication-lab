"use strict";
// FIX 1 — STICKY READS.
//
// The break demo violated monotonic reads only because a single session read
// from TWO replicas at different positions. The cheapest fix: pin a session to
// ONE replica for its whole life. A single replica replays WAL in order, so its
// visible data only moves FORWARD -- a single replica is internally monotonic.
// You may read slightly stale data, but you will never see it go backwards.
//
// Choose which replica to stick to with STICK_TO=replica1 | replica2.
// Run the SAME partition command as the break demo against replica-2; if this
// session is stuck to replica-1 it stays fresh and monotonic; if stuck to
// replica-2 it goes stale but STILL never moves backwards. Either way: zero
// violations.

const { writer, replica1, replica2 } = require("./pools");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const stickTo =
  process.env.STICK_TO === "replica2"
    ? { name: "replica-2", pool: replica2 }
    : { name: "replica-1", pool: replica1 };

async function readN(pool) {
  const { rows } = await pool.query("SELECT n FROM counter WHERE id = 1");
  return Number(rows[0].n);
}

async function startWriter() {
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
  let highWater = -1,
    reads = 0,
    violations = 0;
  while (true) {
    try {
      const n = await readN(stickTo.pool); // ALWAYS the same replica
      reads++;
      if (n < highWater) violations++;
      const flag = n < highWater ? `  <-- VIOLATION (should never happen)` : "";
      highWater = Math.max(highWater, n);
      console.log(
        `read #${String(reads).padStart(4)} from ${stickTo.name}: n=${String(n).padStart(6)}  (violations: ${violations})${flag}`,
      );
    } catch (e) {
      console.error(`read failed:`, e.message);
    }
    await sleep(150);
  }
}

async function main() {
  console.log(
    `Sticky reader pinned to ${stickTo.name}. Expect zero violations.\n`,
  );
  startWriter();
  await startReader();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
