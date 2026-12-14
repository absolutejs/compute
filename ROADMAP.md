# Compute roadmap

## First release

- Typed module tasks, lazily started threads, bounded FIFO, cancellation,
  deadlines, failure recovery and exit-aware shutdown.
- Elysia 2 decorator and typed Eden test. Queue registry integration through
  the existing handler signal. No changes required in either framework.
- Build and package smoke test, bounded burst tests and a timer benchmark.

## Verified since launch

- [HTTP suite](https://github.com/absolutejs/benchmarks/tree/main/http)
  for published Bun, Elysia and AbsoluteJS configurations. It checks load
  generator headroom and contention before accepting comparisons.
- Queue worker tests cover timed cancellation, retries, reclaiming an expired
  lease, fenced completion and draining under saturation with the in-memory
  store. Repeated worker replacement tests transfer queued 4 MiB buffers.
- Optional per-call timing with static labels and no job data.
- One bound task shared by an Eden-typed HTTP endpoint and Queue. Result
  persistence failures exercise Queue retries with the same job ID.
- [AbsoluteJS server integration](https://github.com/absolutejs/absolutejs/pull/435)
  covers task and helper edits, draining old workers, relocated private
  modules, SHA-256 checks and execution from a standalone binary.
- [Worker benchmark](https://github.com/absolutejs/benchmarks/tree/main/compute)
  compares TypeScript, Rust, Go and Wasm for one image kernel.

- [Cluster capacity and PostgreSQL recovery](tests/deployment/README.md)
  cover two processes, shared and dedicated workers, saturation, crashes
  during computation and after persistence, claim fencing and dead letters.
- [Database restart and HTTP contention](tests/deployment/README.md#hosted-contention-results)
  cover session loss, recovery after a committed result and four Queue
  configurations with the same two-slot Compute budget.

- [Automatic foreground reservation and order exports](tests/deployment/README.md#automatic-reservation-in-020)
  compare HTTP contention, TypeScript aggregation, SQLite and gzip.
  A direct rollback after connection loss reproduces the driver failure
  on stock Bun.

## Next verification gates

1. Verify an upstream fix for the remaining raw postgres.js rollback failure and test longer network partitions.
2. Verify downstream deployment systems sign the whole prepared directory
   including hidden worker files, the runtime manifest and private diagnostics.
   Keep the normal CI build fallback. Runtime digests detect changes relative
   to the manifest. Its authenticity depends on the deployment signature.
3. Compare real TypeScript workloads with existing native async APIs, Wasm
   and Node-API. Introduce native dependencies only for measured bottlenecks.
4. Add optional ecosystem manifest discovery for Elysia configuration.
