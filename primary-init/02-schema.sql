-- Demo schema. Created once on the primary; it streams to every replica.

-- A single, monotonically increasing counter. This is the cleanest probe for
-- monotonic reads: its value only ever goes UP on the primary. If a client
-- ever observes it going DOWN across two reads, monotonic reads were violated
-- (because the second read hit a more-lagged replica).
CREATE TABLE counter (
    id          int         PRIMARY KEY,
    n           bigint      NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO counter (id, n) VALUES (1, 0);

-- An append-only event log, useful for watching rows propagate and for
-- read-your-writes tests later.
CREATE TABLE events (
    id          bigserial   PRIMARY KEY,
    payload     text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
