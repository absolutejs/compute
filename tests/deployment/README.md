# Compute deployment tests

Run `bun install --frozen-lockfile` and `bun run test:deployment` from the
repository root on Linux with Docker, systemd user scopes, OpenSSL, at
least two available CPUs and 3 GiB available RAM. Alternatively run the
Compute deployment tests workflow. The script creates its own temporary
PostgreSQL 16 database on a random loopback port, with a random password,
and removes it on exit. It ignores application database URLs.

The database gets 256 MiB and one CPU. All Bun processes together get
896 MiB, two CPUs, zero swap, 96 tasks and a 170-second timeout. The opt-in hosted load test
allows three CPUs for Bun, including its HTTP generator.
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

## Verification on December 14, 2026

[Source cc8b34f](https://github.com/absolutejs/compute/commit/cc8b34fc1a8645b402434d83b3a0489f9fb303b2)
passed locally with Bun 1.4.5+absolute.2 and on a
[clean Ubuntu runner](https://github.com/absolutejs/compute/actions/runs/49302131851)
with Bun 1.4.4. Both used PostgreSQL 16.16, Queue 0.10.4 and queue-postgres
0.2.0. All 24 ordinary tests and all five deployment scenarios passed.

Each shared process admitted one active task and one waiting request.
The dedicated HTTP process returned 42 before the blocked Queue task was
released. Both crash cases left one result row with value 14, one recovery
completion and zero successful stale updates. An exhausted job remained dead.

## Connection loss and restart

The harness locks the jobs table, observes a waiting claim in pg_locks
and terminates only that test session. The job must remain pending with
zero attempts. A second connection is terminated during an INSERT with
a sleeping RETURNING expression. Its uncommitted result must disappear.
These cases check database integrity across client loss. An isolated child
reports whether the driver rejected the query or failed on a deferred
socket write. Supervise workers in production even with claim fencing.

The last case stops the PostgreSQL server after a result commits, waits
for the worker's connection to close and for repeated failures, then
restarts the server on the original data directory. It checks the new
postmaster start time, one lease recovery and a single final result from
two save attempts by the same worker.

## HTTP contention

Select **load** in the deployment workflow or run
`bash tests/deployment/run.sh --smoke` for a short functional check.
The full run rotates four configurations through each position once.
All have two Compute slots. Idle has no jobs, shared runs two concurrent
jobs, reserved runs two jobs with one foreground slot, and dedicated splits one
HTTP and one Queue slot across two processes. Each long-running job loops
over 80,000-iteration synchronous PBKDF2-SHA256 chunks in a worker. The
Elysia route submits a 2,000-iteration task. The generator checks every
response and the jobs check every chunk. SQL handles job claims and
completion outside the measurement window.

After 35 warmup requests per block a separate process schedules 50 HTTP
requests per second for six seconds over loopback. Milliseconds include
delay from scheduled send to verified response. Generator lag is reported
separately. Each block reports nearest-rank percentiles and the number
of completed background chunks. A timeout, incorrect response or more
than 32 outstanding requests fails the run. These measurements describe
this CPU workload and arrival rate only.

## Hosted contention results

[Run 49403592052](https://github.com/absolutejs/compute/actions/runs/49403592052)
on [2e142db](https://github.com/absolutejs/compute/commit/2e142db13308c80575fc245a2ab4316dc6bda189)
passed the 24 ordinary tests and all deployment checks on Bun 1.4.4 and
PostgreSQL 16.16. The runner reported four logical CPUs on a Xeon 8370C.
Both interrupted queries rejected. The worker recovered after a restart.
A local development run on Bun 1.4.5+absolute.2 also exposed a deferred
socket.write error in postgres 3.4.9 on connection loss. It did not recur
in the final local smoke or the hosted run. The driver issue remains open.

[All 16 block summaries](49403592052.json) include 4,800 verified responses.
These are medians of the four block percentiles per mode. Background rates
use the total chunks per 24 measured seconds in each mode.

| Queue configuration | HTTP p50 ms | p95 ms | p99 ms | p99 range ms | chunks/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Idle | 1.44 | 1.96 | 2.35 | 2.20–2.51 | 0 |
| Shared, two jobs | 6.36 | 11.53 | 12.37 | 12.17–13.11 | 169.8 |
| Shared, one job | 1.35 | 1.85 | 2.13 | 1.90–2.19 | 89.3 |
| Separate processes, one job | 1.39 | 1.89 | 2.16 | 1.99–2.22 | 88.8 |

For this two-slot workload, start with Queue concurrency one if HTTP
latency matters. Leaving capacity for HTTP reduced median block p99 by
83% at a cost of 47% of background throughput. This assumes each job
submits one chunk at a time. Fan-out or multiple consumers can still
occupy both slots. Dedicated processes offer independent failure and
restart boundaries. Their latency overlapped the limited shared case.
Generator p99 lag reached 1.67 ms, so small differences near idle are
inconclusive. Repeat with your own workload before setting a budget.

## Reproducing the driver failure

Run `bun run test:deployment` and inspect the Driver lines. The rollback
case uses postgres.js directly. It inserts inside a transaction, waits for
the disposable server to report the session idle in transaction, terminates
that backend and throws from the transaction callback after onclose. In
postgres 3.4.9, src/index.js schedules rollback when a callback throws.
src/connection.js clears the socket on close. A later deferred nextWrite
can try to use that null socket. The child process reports this failure
independently of the database assertions. A passing recovery test proves
the row did not commit. It does not guarantee client survival.

For the export comparison the hosted run generates 10,000 synthetic orders
as JSON. It times paid totals by region using TypeScript inline, TypeScript
in a worker and SQLite json_each in a worker. It separately compares level
6 gzip via Bun.gzipSync in a worker and asynchronous node:zlib. The benchmark
rotates the order and uses three warmups then 30 serial calls per method.
It includes worker transport and checks all outputs outside the timed
interval. It does not measure event loop lag or a database with indexed
rows already loaded.

## Automatic reservation in 0.2.0

[Hosted run](https://github.com/absolutejs/compute/actions/runs/49407233060)
of e61ded7 on Bun 1.4.4 passed 27 ordinary tests and the deployment
assertions. [Block and export measurements](49407233060.json) cover
4,800 verified HTTP responses. The reserved configuration used two
concurrent Queue jobs in a single pool with `reserveForeground: 'auto'`.
Only one job could execute a background chunk at a time.

| Mode | Median block HTTP p99 ms | Block p99 range ms | Chunks/s |
| --- | ---: | ---: | ---: |
| Idle | 2.20 | 2.06–2.62 | 0 |
| Shared | 12.02 | 11.97–12.23 | 170.8 |
| Reserved | 1.86 | 1.77–2.52 | 89.3 |
| Dedicated | 1.89 | 1.86–2.06 | 89.0 |

Reservation cut median block p99 by 85% at a cost of 48% of background
throughput. Generator p99 lag reached 1.76 ms. Small differences between
reserved, dedicated and idle are inconclusive.

| Operation on 574,853 bytes of JSON | p50 ms | p95 ms |
| --- | ---: | ---: |
| Inline TypeScript totals | 0.986 | 2.000 |
| Worker TypeScript totals | 1.314 | 1.859 |
| Worker SQLite JSON totals | 12.683 | 13.940 |
| Worker Bun gzip | 5.261 | 5.712 |
| Async zlib gzip | 5.786 | 6.792 |

For this input, direct TypeScript aggregation had the lowest median.
Compute lets the application move that work off the request thread.
The modest gzip difference alone offers little reason to add a worker
pool to an application already using async zlib.

**Driver limitation.** The isolated claim and late rollback children both
reported socket.write failures with postgres 3.4.9 on stock Bun. The job
stayed pending, uncommitted writes disappeared and the separate restart
scenario recovered one result. Use process supervision and idempotent
writes. Capacity reservation cannot prevent this driver failure.

## Claim recovery with queue-postgres 0.2.1

The claim child now holds the table lock on a second connection. The
supervisor terminates the blocked backend. The interrupted store operation
must reject, the original client must reconnect to a different backend and
the same store must claim the job with zero prior attempts and complete it
with the new token. A socket.write error or child crash fails the test.
The reconnect probe can retry a read if postgres.js surfaces the old
termination error again. No write is blindly replayed.

This fixes Queue's claim path. The separate raw transaction remains a
control for the upstream rollback failure.
