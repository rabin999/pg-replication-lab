# Build PostgreSQL Replication By Hand (1 primary + 1 replica)

This tutorial does **not** hide anything behind an entrypoint script. Docker
Compose only gives you two bare PostgreSQL containers; *you* run every step that
turns one of them into a replica, and each command is explained — what it does,
why you run it, and how to check it worked from your terminal.

**The whole idea in one paragraph:** the primary writes a record of every change
into its write-ahead log (WAL). A replica is a second PostgreSQL server that
connects to the primary, streams that WAL as it is produced, and replays it onto
its own copy of the data. The replica is therefore a live, read-only mirror that
is always a little behind. Everything below is just the plumbing to make that
connection happen.

### Important: PostgreSQL 18 paths

In the PostgreSQL **18** Docker image the data layout changed:

- The volume is mounted at the **parent** directory `/var/lib/postgresql`.
- The actual data directory (`PGDATA`) is `/var/lib/postgresql/18/docker`.

(On PG 17 and earlier it was just `/var/lib/postgresql/data`. Mounting the old
path on an 18 image fails with an "unused mount/volume" error.) Do **not** set
`PGDATA` yourself — the image default is correct. We use these two paths
throughout. For brevity below, **DATADIR = `/var/lib/postgresql/18/docker`**.

**Convention:** all commands run in your **host terminal**. You will talk to the
databases two ways:
- From the host with `psql` (needs a psql client + a password).
- From inside a container with `docker exec` (the `postgres` OS user connects
  over a local socket, so no password is needed there).

If you do not have `psql` on your host, use the `docker exec` form every time.

---

## Step 0 — Start the primary (nothing special yet)

Make a folder and a Compose file with a single, ordinary Postgres server. Note the
volume targets `/var/lib/postgresql` (the parent), as PG 18 requires.

`docker-compose.yml`:

```yaml
services:
  pg-primary:
    image: postgres:18
    container_name: pg-primary
    environment:
      POSTGRES_PASSWORD: postgres      # password for the built-in 'postgres' superuser
    ports:
      - "5432:5432"                    # reach it from the host on localhost:5432
    volumes:
      - primary_data:/var/lib/postgresql   # <-- parent dir, NOT /var/lib/postgresql/data

volumes:
  primary_data:
```

If you already tried the old path, clear the half-made volume first:

```bash
docker compose down -v
```

Start it:

```bash
docker compose up -d
```

**Verify it is alive:**

```bash
# from the host:
PGPASSWORD=postgres psql -h localhost -p 5432 -U postgres -d postgres -c "SELECT version();"

# or from inside the container (no password needed):
docker exec -u postgres pg-primary psql -c "SELECT version();"
```

You now have a normal standalone database. It knows nothing about replication
yet. The next four steps prepare it to feed a replica.

---

## Step 1 — Check the primary can stream WAL

Two settings control whether the primary is *able* to feed replicas. On
PostgreSQL 18 their defaults are already correct, but you must understand them.

```bash
docker exec -u postgres pg-primary psql -c "SHOW wal_level;"
docker exec -u postgres pg-primary psql -c "SHOW max_wal_senders;"
```

- **`wal_level`** — how much detail the primary records in its WAL. It must be at
  least `replica` (the default) so the WAL contains enough information for a
  standby to replay it. The lower setting `minimal` cannot feed a replica.
- **`max_wal_senders`** — how many replicas (WAL sender processes) can stream at
  once. Default is `10`, so there is room for our one replica.

If either were wrong you would change it and restart (not needed on 18, shown so
you know how):

```bash
docker exec -u postgres pg-primary psql -c "ALTER SYSTEM SET wal_level = 'replica';"
docker exec -u postgres pg-primary psql -c "ALTER SYSTEM SET max_wal_senders = 10;"
docker restart pg-primary            # wal_level only takes effect after a restart
```

`ALTER SYSTEM` writes the change into `postgresql.auto.conf` (read on start).
`wal_level` is one of the few settings that needs a full restart, not a reload.

---

## Step 2 — Create a replication role

A replica must log in to the primary to open the WAL stream. Create a dedicated
login role that holds the special `REPLICATION` privilege.

```bash
docker exec -u postgres pg-primary psql -c \
"CREATE ROLE replicator WITH REPLICATION LOGIN;"
```

- **`REPLICATION`** is a distinct privilege that allows opening replication
  connections (not the same as normal read/write access).
- **`LOGIN`** lets the role connect at all.
- We use a dedicated role instead of the `postgres` superuser so the replica has
  only the power it needs.

We set no password because in Step 3 we allow this role to connect with `trust`
(no password) from inside the Docker network, to keep the tutorial focused on
replication rather than auth. In production: a password + `scram-sha-256`.

**Verify:**

```bash
docker exec -u postgres pg-primary psql -c "\du replicator"
```

---

## Step 3 — Let the replica connect (pg_hba.conf)

`pg_hba.conf` is the primary's access-control list: who may connect, to what, from
where, and how. The base image has no line allowing *replication* connections, so
we add one. The file lives in DATADIR (`/var/lib/postgresql/18/docker`).

```bash
docker exec -u postgres pg-primary bash -c \
"echo 'host replication replicator all trust' >> /var/lib/postgresql/18/docker/pg_hba.conf"

docker exec -u postgres pg-primary psql -c "SELECT pg_reload_conf();"
```

Reading the rule `host replication replicator all trust`:
- **`host`** — a TCP connection.
- **`replication`** — a special keyword matching *replication* connections (not a
  real database name).
- **`replicator`** — the role this rule applies to.
- **`all`** — from any client address. (In production: scope to the replica's
  subnet.)
- **`trust`** — accept with no password. (In production: `scram-sha-256`.)

`pg_reload_conf()` re-reads config files without a restart; `pg_hba.conf` changes
only need a reload.

---

## Step 4 — Create a replication slot

A replication slot is a bookmark on the primary that remembers how far the replica
has consumed the WAL, so the primary will **not delete WAL the replica still
needs** — even if the replica disconnects for a while.

```bash
docker exec -u postgres pg-primary psql -c \
"SELECT pg_create_physical_replication_slot('replica_slot');"
```

- **physical** slot = for streaming a whole-server standby (what we are building).
- `replica_slot` is a name of our choosing; the replica will point at it.

**Verify (not active yet — no replica connected):**

```bash
docker exec -u postgres pg-primary psql -c \
"SELECT slot_name, slot_type, active FROM pg_replication_slots;"
```

The primary is now fully prepared. Time to build the replica.

---

## Step 5 — Add the replica container (but do not let it become a database)

Add a second service. The trick: make the container run `sleep infinity` instead
of starting Postgres, so the image **does not** auto-create an independent
database. We want an empty box with the Postgres tools inside, so we can clone the
primary ourselves. Again the volume targets the parent `/var/lib/postgresql`.

Important: you must set **both** `entrypoint` and `command`. The image's default
command is `postgres`; if you override only `entrypoint`, Docker still appends
`postgres`, so the container would try to run `sleep infinity postgres` and crash
with `sleep: invalid time interval 'postgres'`. Setting `command` replaces that.

Add to `docker-compose.yml`:

```yaml
  pg-replica:
    image: postgres:18
    container_name: pg-replica
    entrypoint: ["sleep"]                  # override the image's startup...
    command: ["infinity"]                  # ...so it runs `sleep infinity` (NOT a database)
    ports:
      - "5433:5432"                        # reach the replica on localhost:5433
    volumes:
      - replica_data:/var/lib/postgresql   # parent dir
    depends_on:
      - pg-primary
```

and add its volume under `volumes:`:

```yaml
  replica_data:
```

Bring it up:

```bash
docker compose up -d
```

`pg-replica` is now running `sleep` — no database inside it yet, just an empty
mounted directory and the Postgres binaries.

---

## Step 6 — Clone the primary with pg_basebackup

`pg_basebackup` makes a physical, byte-for-byte copy of the primary's data
directory over a replication connection. This is how every standby is born.

First make the empty mounted directory owned by `postgres` (a fresh volume starts
owned by root), make sure the parent of DATADIR exists, and make sure DATADIR
itself is absent so `pg_basebackup` can create it cleanly (Docker may have copied
an empty skeleton into the volume):

```bash
docker exec -u root    pg-replica bash -c "chown -R postgres:postgres /var/lib/postgresql"
docker exec -u postgres pg-replica bash -c "mkdir -p /var/lib/postgresql/18 && rm -rf /var/lib/postgresql/18/docker"
```

Now run the clone, as the `postgres` user, writing into DATADIR:

```bash
docker exec -u postgres pg-replica pg_basebackup \
  --host=pg-primary \
  --username=replicator \
  --pgdata=/var/lib/postgresql/18/docker \
  --wal-method=stream \
  --slot=replica_slot \
  --write-recovery-conf \
  --progress --verbose
```

Every flag, explained:
- **`--host=pg-primary`** — connect to the primary by its service name.
- **`--username=replicator`** — log in as the replication role (no password, thanks
  to the `trust` rule).
- **`--pgdata=...`** — where to write the copy: the replica's DATADIR.
- **`--wal-method=stream`** — also stream the WAL produced *during* the copy, so the
  result is internally consistent and ready to continue.
- **`--slot=replica_slot`** — tie this standby to the slot we created.
- **`--write-recovery-conf`** — the important one: writes connection settings into
  `postgresql.auto.conf` **and** creates the `standby.signal` file — the two things
  that make this copy behave as a replica.
- **`--progress --verbose`** — show progress.

---

## Step 7 — Look at what pg_basebackup created

Do not skip this — it demystifies the whole thing. Two artifacts now exist in
DATADIR:

```bash
# 1) an EMPTY marker file. Its mere presence says "start in standby mode".
docker exec -u postgres pg-replica ls -l /var/lib/postgresql/18/docker/standby.signal

# 2) the connection settings telling the replica how to reach the primary.
docker exec -u postgres pg-replica cat /var/lib/postgresql/18/docker/postgresql.auto.conf
```

In `postgresql.auto.conf` you will see:
- **`primary_conninfo`** — how to connect to the primary (host, user).
- **`primary_slot_name`** — the slot to use (`replica_slot`).

That is the entire "configuration" of a streaming replica: an empty signal file
plus one connection string.

---

## Step 8 — Start the replica

The container's main process is `sleep`, so we start Postgres ourselves with
`pg_ctl`. Because `standby.signal` is present, it boots into recovery (standby)
mode and connects to the primary to stream WAL.

```bash
docker exec -u postgres pg-replica pg_ctl \
  -D /var/lib/postgresql/18/docker \
  -l /tmp/replica.log \
  -o "-c listen_addresses='*'" \
  start
```

- **`-D`** — which data directory to start (DATADIR).
- **`-l /tmp/replica.log`** — write the server log here. If it fails to start:
  `docker exec pg-replica cat /tmp/replica.log`.
- **`-o "-c listen_addresses='*'"`** — accept connections on all interfaces so you
  can reach it from the host on port 5433.

---

## Step 9 — Verify replication is actually live

Four checks, from least to most convincing.

**1) The replica knows it is a standby:**

```bash
PGPASSWORD=postgres psql -h localhost -p 5433 -U postgres -d postgres -c \
"SELECT pg_is_in_recovery();"
# expect: t   (true = it is a replica)
```

**2) The primary sees the replica streaming:**

```bash
PGPASSWORD=postgres psql -h localhost -p 5432 -U postgres -d postgres -c \
"SELECT client_addr, state, sync_state FROM pg_stat_replication;"
# expect: one row, state = streaming
```

**3) Data written on the primary appears on the replica:**

```bash
# write on the PRIMARY (5432):
PGPASSWORD=postgres psql -h localhost -p 5432 -U postgres -d postgres -c \
"CREATE TABLE demo(id int); INSERT INTO demo VALUES (42);"

# read it back from the REPLICA (5433):
PGPASSWORD=postgres psql -h localhost -p 5433 -U postgres -d postgres -c \
"SELECT * FROM demo;"
# expect: 42
```

**4) The replica refuses writes (it is read-only):**

```bash
PGPASSWORD=postgres psql -h localhost -p 5433 -U postgres -d postgres -c \
"INSERT INTO demo VALUES (1);"
# expect: ERROR: cannot execute INSERT in a read-only transaction
```

If all four behave as shown, you have built streaming replication by hand.

---

## Step 10 — (Optional) watch the lag

```bash
PGPASSWORD=postgres psql -h localhost -p 5432 -U postgres -d postgres -c \
"SELECT application_name,
        pg_current_wal_lsn() AS primary_lsn,
        replay_lsn,
        pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes
 FROM pg_stat_replication;"
```

`lag_bytes` is how far behind the replica is, in bytes of WAL — usually near zero
on one host.

---

## What you just did (the mental model)

1. Made the primary record enough WAL and allow a streaming login (`wal_level`,
   role, `pg_hba.conf`).
2. Protected the WAL with a **slot** so the replica can always catch up.
3. **Cloned** the primary's data directory with `pg_basebackup`.
4. That clone got a `standby.signal` file (be a replica) and a `primary_conninfo`
   (how to reach the primary).
5. Started it; it connected and now **streams and replays WAL** forever, staying a
   read-only mirror.

Nothing here was magic — each file and setting maps to one of those five ideas.

---

## Cleanup

```bash
docker compose down -v      # stops both containers and deletes their data volumes
```

---

## How this differs from an "automatic" setup

In a production-style lab, an **entrypoint script** runs Steps 6–8 for you on the
replica's first boot (clone, then start), and config is applied with `-c` flags or
a mounted file instead of by hand. The mechanics are identical to what you just
did — the script only automates these exact commands. Now that you have done them
yourself, the automated version is no longer a black box.
