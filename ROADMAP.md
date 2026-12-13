# Compute roadmap

## Local preview

- Typed module tasks, lazily started threads, bounded FIFO, cancellation,
  deadlines, failure recovery and exit-aware shutdown.
- Elysia 2 decorator and typed Eden test. Queue registry integration through
  the existing handler signal. No changes required in either framework.
- Build and package smoke test, bounded burst tests and a timer benchmark.

## Next verification gates

1. Add repeatable HTTP baselines for Bun, Elysia and AbsoluteJS. Record host
   contention, versions, server and client CPU, process-tree RSS, p50/p95/p99
   and throughput. Alternate order and reject noisy runs before publishing
   numbers. Profile the incremental cost of AbsoluteJS middleware.
2. Exercise real queue leases, retries, shutdown under saturation, large
   transfers and worker churn under cgroup limits. Add per-task timing and
   optional telemetry without payload capture. Compare shared pools with
   dedicated Queue processes under clustered deployment.
3. Teach AbsoluteJS dev and build to discover and emit separate task entries.
   Test edits with in-flight work, production manifests and compiled binaries.
   Bind worker files and task modules to the signed build artifact and verify
   their integrity on reuse. Retain the normal CI build fallback.
4. Evaluate sharing scheduling primitives with the existing build pool. Keep
   build-only batch thresholds and inline fallback out of HTTP execution.
   Require build output parity and memory regression tests before migration.
5. Compare real TypeScript workloads with existing native async APIs, Wasm
   and Node-API. Introduce native dependencies only for measured bottlenecks.
6. Complete package metadata, licensing, ecosystem manifest, changelog and
   release checks before enabling publication. Keep Elysia optional and verify
   that a consumer can install the packed package without any web framework.
