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

## Next verification gates

1. Compare shared pools and dedicated Queue processes under clustered
   deployment. Validate lease recovery with the PostgreSQL adapter.
2. Teach AbsoluteJS dev and build to discover and emit separate task entries.
   Test edits with in-flight work, production manifests and compiled binaries.
   Bind worker files and task modules to the signed build artifact and verify
   their integrity on reuse. Retain the normal CI build fallback.
3. Compare real TypeScript workloads with existing native async APIs, Wasm
   and Node-API. Introduce native dependencies only for measured bottlenecks.
4. Add optional ecosystem manifest discovery for Elysia configuration.
