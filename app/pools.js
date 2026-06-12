"use strict";
// Three connection pools inside ONE application:
//   writer   -> primary  (port 5432)  : all writes go here
//   replica1 -> replica 1 (port 5433) : reads
//   replica2 -> replica 2 (port 5434) : reads
//
// A "pool" is a set of reusable TCP connections. node-postgres hands you a
// connection from the pool per query and returns it afterward, so you are not
// opening a fresh socket on every request. Each pool points at a DIFFERENT
// server, which is the whole point: this app reads from two independent
// replicas that can be at different replication positions.
//
// Hosts/ports are overridable via env so the same code runs whether you launch
// node on the host (localhost + mapped ports) or inside a container on app_net
// (service names + 5432). Defaults target the host.

const { Pool } = require("pg");

const base = {
  user: process.env.PGUSER || "app",
  password: process.env.PGPASSWORD || "app",
  database: process.env.PGDATABASE || "appdb",
  max: 5, // up to 5 sockets per pool
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 5000,
};

const writer = new Pool({
  ...base,
  host: process.env.PRIMARY_HOST || "localhost",
  port: Number(process.env.PRIMARY_PORT || 5432),
});

const replica1 = new Pool({
  ...base,
  host: process.env.REPLICA1_HOST || "localhost",
  port: Number(process.env.REPLICA1_PORT || 5433),
});

const replica2 = new Pool({
  ...base,
  host: process.env.REPLICA2_HOST || "localhost",
  port: Number(process.env.REPLICA2_PORT || 5434),
});

// NOTE: node-postgres returns bigint (int8) columns as STRINGS to avoid
// precision loss. Our counter stays small, so Number() is safe here; in real
// systems with large bigints, keep them as strings or use BigInt.

module.exports = { writer, replica1, replica2 };
