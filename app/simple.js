"use strict";

/*
 * simple.js
 * ---------
 * The simplest possible demonstration of streaming replication. No lag tricks,
 * no consistency scenarios -- just the three things that matter:
 *
 *   1. Write a row on the PRIMARY.
 *   2. Read it back from a REPLICA (it got there automatically via replication).
 *   3. Prove the REPLICA refuses writes, because a replica is read-only.
 *
 * Run it with:  node simple.js   (or: pnpm simple)
 */

// Three pools are defined in pools.js. We only need the writer (primary) and one
// reader (replica-1) here, but we import replica2 too so we can close it cleanly
// on exit.
const { writer, replica1, replica2 } = require("./pools");

// Tiny helper: pause for `ms` milliseconds (returns a Promise so we can `await`).
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The 20 demo products. Kept here too so this file works even on a cluster that
// was started before primary-init/03-products.sql existed.
const PRODUCTS = [
  ["KB-100", "Mechanical Keyboard", "peripherals", 8999, 50],
  ["MS-200", "Wireless Mouse", "peripherals", 3499, 120],
  ["MN-271", "27-inch 4K Monitor", "displays", 21999, 30],
  ["MN-321", "32-inch Ultrawide Monitor", "displays", 34999, 18],
  ["HS-300", "Noise-Cancelling Headset", "audio", 12999, 60],
  ["SP-110", "Desktop Speakers", "audio", 5499, 45],
  ["WC-720", "1080p Webcam", "video", 6999, 80],
  ["WC-410", "4K Webcam", "video", 13999, 25],
  ["DK-500", "USB-C Docking Station", "accessories", 9999, 40],
  ["HB-070", "7-Port USB Hub", "accessories", 2999, 150],
  ["CH-900", "Ergonomic Office Chair", "furniture", 24999, 15],
  ["DS-880", "Standing Desk", "furniture", 39999, 10],
  ["SSD-1TB", "1TB NVMe SSD", "storage", 8999, 90],
  ["SSD-2TB", "2TB NVMe SSD", "storage", 15999, 55],
  ["HDD-4TB", "4TB External Hard Drive", "storage", 9999, 70],
  ["RAM-16", "16GB DDR5 Memory Kit", "components", 6499, 100],
  ["RAM-32", "32GB DDR5 Memory Kit", "components", 11999, 65],
  ["GPU-X1", "Mid-Range Graphics Card", "components", 29999, 12],
  ["PSU-750", "750W Power Supply", "components", 9499, 35],
  ["CBL-USB", "USB-C Cable 2m", "accessories", 1299, 300],
];

// Format integer cents as a dollar string, e.g. 8999 -> "$89.99".
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

/*
 * Make sure the products table exists and is seeded. This runs on the PRIMARY;
 * the table and its rows then replicate to every replica on their own.
 * CREATE ... IF NOT EXISTS and ON CONFLICT make it safe to run repeatedly.
 */
async function ensureProducts() {
  await writer.query(`
    CREATE TABLE IF NOT EXISTS products (
      id          serial      PRIMARY KEY,
      sku         text        UNIQUE NOT NULL,
      name        text        NOT NULL,
      category    text        NOT NULL,
      price_cents int         NOT NULL,
      stock       int         NOT NULL,
      created_at  timestamptz NOT NULL DEFAULT now()
    );
  `);

  // Insert all 20 products; skip any whose sku already exists.
  for (const [sku, name, category, price_cents, stock] of PRODUCTS) {
    await writer.query(
      `INSERT INTO products (sku, name, category, price_cents, stock)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (sku) DO NOTHING`,
      [sku, name, category, price_cents, stock],
    );
  }
  console.log("PRIMARY: products table ready and seeded.\n");
}

/*
 * Step 1 + 2: write a fresh row on the primary, then read it back from a replica
 * to show that replication carried it across with no extra work on our part.
 */
async function writeOnPrimaryThenReadFromReplica() {
  // A unique sku so the demo can be run many times.
  const sku = `DEMO-${Date.now()}`;

  // --- write on the PRIMARY ---
  await writer.query(
    `INSERT INTO products (sku, name, category, price_cents, stock)
     VALUES ($1, $2, $3, $4, $5)`,
    [sku, "Demo Widget", "demo", 1999, 100],
  );
  console.log(`PRIMARY: inserted ${sku} (Demo Widget, ${dollars(1999)})`);

  // Replication is asynchronous. On one host it is usually well under 50ms, but
  // we wait a moment so the row is certain to have arrived before we read it.
  await sleep(300);

  // --- read it back from the REPLICA ---
  const { rows } = await replica1.query(
    "SELECT sku, name, price_cents FROM products WHERE sku = $1",
    [sku],
  );

  if (rows.length > 0) {
    const p = rows[0];
    console.log(
      `REPLICA: found ${p.sku} -> ${p.name} ${dollars(p.price_cents)}  (replicated!)\n`,
    );
  } else {
    console.log(
      "REPLICA: not found yet -- replication lag; try a longer wait.\n",
    );
  }

  // Show that ordinary read queries work fine on the replica.
  const list = await replica1.query(
    "SELECT id, sku, name, price_cents FROM products ORDER BY id LIMIT 5",
  );
  console.log("REPLICA: first 5 products (read-only query):");
  for (const p of list.rows) {
    console.log(
      `  #${String(p.id).padStart(2)}  ${p.sku.padEnd(8)}  ${p.name.padEnd(26)}  ${dollars(p.price_cents)}`,
    );
  }
}

/*
 * Step 3: prove a replica is read-only. We try to UPDATE on the replica and
 * expect it to fail. Postgres raises SQLSTATE 25006 (read_only_sql_transaction)
 * because a standby cannot accept writes -- it only replays the primary's WAL.
 */
async function demonstrateReplicaIsReadOnly() {
  console.log("\nTrying to WRITE on the replica (this should fail)...");
  try {
    await replica1.query("UPDATE products SET stock = stock + 1 WHERE id = 1");
    // If we ever reach this line, something is wrong with the setup.
    console.log(
      "UNEXPECTED: the replica accepted a write. A replica should never do this.",
    );
  } catch (err) {
    console.log(`REPLICA correctly rejected the write: ${err.message}`);
    if (err.code) {
      console.log(
        `  SQLSTATE ${err.code}  (25006 = read_only_sql_transaction)`,
      );
    }
  }
}

// Run the three steps in order, then close all pools so the process exits cleanly.
async function main() {
  try {
    await ensureProducts();
    await writeOnPrimaryThenReadFromReplica();
    await demonstrateReplicaIsReadOnly();
  } finally {
    await Promise.all([writer.end(), replica1.end(), replica2.end()]);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
