# PostgreSQL Streaming Replication

A small, self-contained project for learning PostgreSQL physical streaming
replication on a single machine with Docker: how a primary streams changes to
read-only replicas, how to measure replication lag, and how an application keeps
its reads consistent (monotonic reads / read-your-writes) when replicas lag.

PostgreSQL **18** · Node driver `pg` **8.21+** · Docker Compose v2.

> **Background reading:** [Understanding PostgreSQL Replication](https://app.notion.com/p/devrabin/Understanding-PostgreSQL-Replication-37ce7a0b11ed80bea046c0aa84057c7a?source=copy_link) — the concepts behind this project, in long form.

## Contents

- [How replication connects](#how-replication-connects)
- [Topology and ports](#topology-and-ports)
- [Directory structure](#directory-structure)
- [Setup the databases](#setup-the-databases)
- [Connecting](#connecting)
- [Setup the Node app](#setup-the-node-app)
- [Application scripts (run these)](#application-scripts-run-these)
  - [pools.js — shared connection pools](#poolsjs--shared-connection-pools-not-run-directly)
  - [simple.js — basic replication](#simplejs--basic-replication)
  - [break.js — see monotonic reads break](#breakjs--see-monotonic-reads-break)
  - [sticky.js — fix 1, sticky reads](#stickyjs--fix-1-sticky-reads)
  - [read-your-writes.js — fix 2, LSN wait](#read-your-writesjs--fix-2-lsn-wait)
- [Generating writes and measuring lag](#generating-writes-and-measuring-lag)
- [Inducing lag on purpose](#inducing-lag-on-purpose)
- [SQL reference](#sql-reference)
- [How violations are detected (high-water mark)](#how-violations-are-detected-high-water-mark)
- [Troubleshooting](#troubleshooting)
- [Teardown](#teardown)

---

## How replication connects

A replica is just another PostgreSQL server that continuously replays the
primary's write-ahead log (WAL). The primary never waits for the replica
(asynchronous), which is exactly why lag exists. The flow of one write:

```
 PRIMARY (read + write)                              REPLICA (read only)
 ======================                              ===================

 client issues a write
   -> backend records the change as a WAL record
   -> WAL is written to pg_wal (on disk) and flushed
   -> COMMIT is acknowledged to the client      (async: does NOT wait for the replica)
   -> the WAL sender process reads the new WAL

        |
        |   TCP replication connection  (WAL stream)
        v

                                  -> WAL receiver writes the WAL into its own pg_wal
                                  -> startup/recovery process replays it onto data pages
                                  -> only now is the change visible to reads on the replica
```

Two supporting pieces make this reliable:

- A **replication slot** on the primary remembers how far each replica has read,
  so the primary will not delete WAL a replica still needs (even across a
  disconnect).
- `standby.signal` in the replica's data directory marks the server as a replica,
  keeping it in read-only recovery mode.

---

## Topology and ports

Two separate Docker networks, mirroring production: replication traffic and
client traffic do not share a path.

```
 app_net  (client traffic)            db_backend  (replication traffic only)
 -------------------------            ------------------------------------
 host:5432  ->  primary               primary  ==WAL stream==>  replica-1
 host:5433  ->  replica-1             primary  ==WAL stream==>  replica-2
 host:5434  ->  replica-2
```

Because the two paths are separate, you can cut the replication network to one
replica and watch its lag grow while the application can still read its (stale)
data on the client network.

---

## Directory structure

```
pg-replication-lab/
├── README.md
├── docker-compose.yml          primary + 2 replicas, 2 networks
├── load.sh                     write generator (drives replication)
├── observe.sql                 lag-measurement queries
├── primary-init/
│   ├── 01-replication.sh       creates replication role, slots, pg_hba rules
│   ├── 02-schema.sql           demo tables: counter, events
│   └── 03-products.sql         products table seeded with 20 rows
├── replica/
│   └── entrypoint.sh           bootstraps each replica via pg_basebackup
└── app/
    ├── package.json            Node project (CommonJS) + run scripts
    ├── pools.js                connection pools: 1 writer, 2 readers (shared module)
    ├── simple.js               basic replication: write on primary, read on replica
    ├── break.js                shows monotonic reads breaking under lag
    ├── sticky.js               fix 1: sticky reads
    └── read-your-writes.js     fix 2: LSN-wait read-your-writes
```

---

## Setup the databases

Start the primary and both replicas:

```bash
cd pg-replication-lab
chmod +x primary-init/*.sh replica/entrypoint.sh load.sh
docker compose up -d
docker compose logs -f pg-replica-1     # watch the base backup, then "ready", Ctrl-C to stop tailing
```

Confirm both replicas are streaming (run against the primary):

```bash
psql postgresql://app:app@localhost:5432/appdb -c \
"SELECT application_name, state, sync_state FROM pg_stat_replication;"
# Expect 2 rows, state = streaming, sync_state = async.
```

What each infrastructure file does:

| File | Role |
|------|------|
| `docker-compose.yml` | Defines the primary, two replicas, and the two networks. |
| `primary-init/01-replication.sh` | Runs once on first boot: creates the `replicator` role, two replication slots, and `pg_hba.conf` rules. |
| `primary-init/02-schema.sql` | Creates `counter` (a monotonic counter) and `events` (append-only). |
| `primary-init/03-products.sql` | Creates `products` and seeds 20 rows. |
| `replica/entrypoint.sh` | On first boot clones the primary with `pg_basebackup`, then starts as a hot standby. |
| `load.sh` | Generates continuous writes on the primary. |
| `observe.sql` | Lag-measurement queries (primary and replica). |

> Init scripts in `primary-init/` run **only on a fresh data volume**. If the
> cluster already exists, recreate it with `docker compose down -v && docker compose up -d`
> to re-run them (the app scripts also create their tables on demand, so this is
> usually not required).

---

## Connecting

Connections use a standard DSN: `postgresql://USER:PASSWORD@HOST:PORT/DATABASE`.

| Role      | Host:Port      | User / Password | Database |
|-----------|----------------|-----------------|----------|
| primary   | localhost:5432 | app / app       | appdb    |
| replica-1 | localhost:5433 | app / app       | appdb    |
| replica-2 | localhost:5434 | app / app       | appdb    |

Writes go only to the primary. Replicas are read-only — an `INSERT`/`UPDATE`
against 5433/5434 fails with `cannot execute ... in a read-only transaction`.

---

## Setup the Node app

The scripts live in `app/`. Install dependencies once:

```bash
cd app
pnpm install        # or: npm install / yarn
```

The scripts are wired into `package.json`, so you can run them two ways:

```bash
pnpm <script>       # e.g. pnpm simple
node <file>.js      # e.g. node simple.js
```

| Script        | File                 | Needs lag? |
|---------------|----------------------|------------|
| `pnpm simple` | `simple.js`          | No         |
| `pnpm break`  | `break.js`           | Yes        |
| `pnpm sticky` | `sticky.js`          | Yes        |
| `pnpm ryw`    | `read-your-writes.js`| Optional   |

"Needs lag" means the demo is only interesting once a replica is behind — see
[Inducing lag on purpose](#inducing-lag-on-purpose).

---

## Application scripts (run these)

All scripts assume the databases are up (`docker compose up -d`) and you have run
`pnpm install` inside `app/`.

### `pools.js` — shared connection pools (not run directly)

This file is imported by every other script; you do not run it on its own. It
creates three connection pools (a pool is a set of reusable TCP connections), each
pointed at a different server:

- `writer`   -> primary  (localhost:5432) — all writes
- `replica1` -> replica-1 (localhost:5433) — reads
- `replica2` -> replica-2 (localhost:5434) — reads

Hosts and ports can be overridden with environment variables when you need to
point at a different machine: `PRIMARY_HOST`, `PRIMARY_PORT`, `REPLICA1_HOST`,
`REPLICA1_PORT`, `REPLICA2_HOST`, `REPLICA2_PORT`, `PGUSER`, `PGPASSWORD`,
`PGDATABASE`.

### `simple.js` — basic replication

The plainest demo. Start here.

**Run:**

```bash
pnpm simple
```

**What it does:**

1. Creates and seeds the `products` table on the **primary** (safe to re-run).
2. Inserts one new product on the **primary**, waits ~300ms, then reads it back
   from **replica-1** — proving replication carried it over with no extra work.
3. Attempts a write **on the replica** and shows it is rejected, because replicas
   are read-only.

**What you'll see:**

```
PRIMARY: products table ready and seeded.
PRIMARY: inserted DEMO-1718... (Demo Widget, $19.99)
REPLICA: found DEMO-1718... -> Demo Widget $19.99  (replicated!)
REPLICA: first 5 products (read-only query):
  # 1  KB-100    Mechanical Keyboard         $89.99
  ...
Trying to WRITE on the replica (this should fail)...
REPLICA correctly rejected the write: cannot execute UPDATE in a read-only transaction
  SQLSTATE 25006  (25006 = read_only_sql_transaction)
```

### `break.js` — see monotonic reads break

Shows a real bug replication causes: one session reading across two replicas at
different lag can see a value go **backwards** in time.

**Run (two terminals):**

```bash
# Terminal 1 — start the reader (round-robins across both replicas):
pnpm break

# Terminal 2 — create lag on replica-2 so the two replicas diverge:
docker network disconnect pg-replication-lab_db_backend pg-replica-2
# ...watch violations appear in Terminal 1, then heal:
docker network connect    pg-replication-lab_db_backend pg-replica-2
```

**What you'll see** (after disconnecting replica-2):

```
read #41 from replica-1: n=140  (violations so far: 0)
read #42 from replica-2: n=121  (violations so far: 1)  <-- VIOLATION: saw 121 after already seeing 140
```

Before you induce lag, the violation count stays **0** — that is the healthy
case, not a bug. See [How violations are detected](#how-violations-are-detected-high-water-mark).

### `sticky.js` — fix 1, sticky reads

The cheapest fix: pin a session to a single replica. One replica replays WAL in
order, so its data only moves forward — the session never sees values go backward.

**Run:**

```bash
pnpm sticky                     # pinned to replica-1
STICK_TO=replica2 pnpm sticky   # pinned to replica-2 instead
```

Induce lag the same way as `break.js` (Terminal 2). Expect the violation count to
stay **0** even while a replica is lagging — pinned to a lagged replica you read
slightly stale data, but it is still monotonic.

### `read-your-writes.js` — fix 2, LSN wait

The strongest fix. After each write it records the primary's WAL position (LSN),
then waits until the target replica has replayed past that position before
reading — guaranteeing you always see your own write. If the replica cannot catch
up in time, it falls back to reading the primary.

**Run:**

```bash
pnpm ryw
```

**What you'll see:**

```
write #12 lsn=0/1A2B3C4  ->  read n=612 from replica-1 (waited 41ms)
write #13 lsn=0/1A2B7F0  ->  read n=613 from replica-2 (waited 58ms)
```

Now induce lag on the replica it is reading: instead of returning stale data, it
reports `from primary (fallback)`. The violation count stays **0** throughout.

---

## Generating writes and measuring lag

`break.js`/`sticky.js`/`ryw` create their own write traffic. To generate writes
independently (for the lag queries below), use `load.sh`:

```bash
# Terminal A — drive writes (default 1/sec; pass 0.1 for heavy load):
./load.sh

# Terminal B — watch lag from the primary, refreshing every second:
watch -n 1 "psql postgresql://app:app@localhost:5432/appdb -c \
\"SELECT application_name, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes, replay_lag FROM pg_stat_replication;\""
```

---

## Inducing lag on purpose

On one host replicas stay at near-zero lag, so you must create lag yourself.

**Option A — hard partition** (cut one replica's replication network):

```bash
docker network disconnect pg-replication-lab_db_backend pg-replica-2   # lag grows
docker network connect    pg-replication-lab_db_backend pg-replica-2   # heals, catches up
```

**Option B — controlled constant delay** (replica-2 always replays 5s late):

```bash
psql postgresql://app:app@localhost:5434/appdb -c \
"ALTER SYSTEM SET recovery_min_apply_delay = '5s';"
docker restart pg-replica-2
# to undo: set the value back to '0' and restart again.
```

If the network name errors, run `docker network ls` and use the one ending in
`_db_backend`.

---

## SQL reference

**Lag from the primary** (`pg_stat_replication` has one row per replica):

```sql
SELECT
    application_name,
    state,                                              -- streaming when healthy
    sync_state,                                         -- async / sync
    pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)   AS replay_lag_bytes,
    write_lag, flush_lag, replay_lag
FROM pg_stat_replication;
```

`replay_lag_bytes` is the honest "how far behind." `replay_lag` is the time delay
readers feel (a row is not visible on a replica until it is replayed).

**Lag from a replica:**

```sql
SELECT
    pg_is_in_recovery()                       AS is_standby,     -- true on a replica
    pg_last_wal_receive_lsn()                 AS received,
    pg_last_wal_replay_lsn()                  AS replayed,
    now() - pg_last_xact_replay_timestamp()   AS replay_lag_time;
```

Note: `replay_lag_time` only tells the truth while writes are flowing — on an idle
primary it keeps growing though the replica is caught up. Trust the byte distance
from the primary instead.

**Slot retention** (run on the primary; a disconnected replica's slot holds WAL):

```sql
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;
```

**Inspecting MVCC row versions** (hidden system columns):

```sql
-- xmin = transaction that created this version; xmax = transaction that deleted it (0 = live)
SELECT xmin, xmax, * FROM counter;
```

**Running `observe.sql`** — it mixes primary-only and replica-only queries, so
connect to the right server and read the matching block:

```bash
psql postgresql://app:app@localhost:5432/appdb     # primary
appdb=# \i observe.sql

psql postgresql://app:app@localhost:5433/appdb     # replica-1 (5434 for replica-2)
appdb=# \i observe.sql
```

---

## How violations are detected (high-water mark)

`break.js` and `sticky.js` check for violations with a simple running maximum
called the **high-water mark** — the largest value the session has seen so far.
The logic, step by step:

1. Start with `highWater = -1` (nothing seen yet).
2. Read a value `n` from a replica.
3. If `n` is **less than** `highWater`, the data moved backwards → record a violation.
4. Set `highWater = max(highWater, n)`.
5. Repeat from step 2.

Because `highWater` only ever rises, any later read that returns an older (smaller)
value is caught. Example:

```
read 140  ->  highWater = 140        ok
read 121  ->  121 < 140              VIOLATION   (highWater stays 140)
read 145  ->  highWater = 145        ok
```

The check is purely an observer — it does not change the database, it just measures
whether the read path stayed consistent. `break.js` trips it (reads bounce between a
fresh and a lagged replica); `sticky.js` and `read-your-writes.js` keep the sequence
non-decreasing, so the count stays at zero.

---

## Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| `break.js` shows 0 violations | Replicas are caught up (healthy). Induce lag first. |
| `cannot execute UPDATE in a read-only transaction` | You wrote to a replica. Write to the primary (5432). This is also exactly what `simple.js` demonstrates on purpose. |
| `simple.js` says "not found yet" on the replica | Replication lag was longer than the 300ms wait; rare on one host. Re-run, or increase the wait in the file. |
| Replica won't start / `pg_basebackup` waits | Primary not ready yet; check `docker compose logs pg-primary`. |
| Partition command says "network not found" | Run `docker network ls`; use the network ending in `_db_backend`. |

---

## Teardown

```bash
docker compose down -v     # -v also deletes the data volumes (clean slate)
```

Omit `-v` to keep the data between runs.
