# Compute deployment tests

Run `bun install --frozen-lockfile` and `bun run test:deployment` from the
repository root on Linux with Docker, systemd user scopes, OpenSSL, at
least two available CPUs and 3 GiB available RAM. Alternatively run the
Compute deployment tests workflow. The script creates its own temporary
PostgreSQL 16 database on a random loopback port, with a random password,
and removes it on exit. It ignores application database URLs.

The database gets 256 MiB and one CPU. All Bun processes together get
896 MiB, two CPUs, zero swap, 96 tasks and a 90-second timeout.
The test uses the published Queue and PostgreSQL adapter plus this
checkout's Compute implementation. It uses a miniature schema matching
the adapter and a separate results table with a primary key on job ID.

## What the tests establish

- Two Bun processes with AbsoluteJS cluster environment variables each get
  one worker from a budget of two. Each Queue job holds its worker until
  released. A loopback Elysia request waits in each pool, and one further
  submission per pool rejects with `OVERLOADED`. A worker or memory budget
  that cannot cover both processes rejects with `NO_CAPACITY`.
- One HTTP process and one dedicated Queue process, both configured with
  `processes: 2`, get the same total capacity. HTTP finishes while the
  background job is held. This checks scheduling under contention. The
  task uses a deterministic gate, so these are not throughput measurements.
- A killed process leaves a claimed job. For a crash during computation,
  two independent Queue workers poll after real lease expiry. For a crash
  between committing a result and acknowledging the job, two connections
  race to reap at the exact expiry timestamp. The test checks the previous
  millisecond too. One worker reclaims the job and stale completion and
  failure calls cannot update its new claim.
- A primary key and `ON CONFLICT DO NOTHING` keep one committed result
  across repeated execution. The test checks that the retry actually
  encounters a duplicate after the second crash. The final attempt expiring
  sends the job to the dead-letter state.

## Deployment choices

Use one shared pool per process when waiting behind background jobs is
acceptable. Reserve a dedicated process for latency-sensitive HTTP work or
background jobs that routinely fill the pool. Count all processes sharing
a budget, including independently launched workers. AbsoluteJS can only
set the cluster count for processes it launches. For separate resource
groups, size each group against its own limits.

Set Queue's lease above the handler deadline with headroom for database
operations. Allow time for both Compute queueing and result persistence.
Use claim fencing and idempotent writes. Fencing protects Queue state.
External effects still need their own idempotency keys or transactional
outbox. These tests do not simulate database failover, host loss or
a network partition.
