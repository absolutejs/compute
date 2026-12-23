# @absolutejs/compute

Run trusted, CPU-intensive tasks in a bounded pool of Bun threads or child processes.
Prefer a native asynchronous API when one already does the job. Queue owns
durability, retries and scheduling. Compute owns execution while a caller waits.

## Define a task

Use one default export per file. Keep module initialization cheap and free of
side effects because the caller and worker both import this file.

```ts
// total.ts
import { defineTask } from '@absolutejs/compute';

export default defineTask(import.meta.url, (values: Float64Array) => {
    let total = 0;
    for (const value of values) total += value;
    return { total };
});
```

## Isolate a native task

Use Compute 0.8.0 or newer and current stable Rust. In an existing Bun app,
scaffold a typed sum over an Int32Array and build it for the current machine.

```sh
bun add @absolutejs/compute
bun run absolute-compute init src/backend/nativeSum
# Outside absolute dev, also run
bun run absolute-compute build src/backend/nativeSum
bun run absolute-compute check src/backend/nativeSum
```

This creates `nativeSum.ts` and `nativeSum.rs`. The build writes a target-named
library in `nativeSum.native/`. The sum illustrates the binding, not a reason to
move small additions across a process boundary. Profile the whole operation.

```ts
import { bindTask, createPool } from '@absolutejs/compute';
import nativeSum from './nativeSum';

const pool = createPool({
    isolation: 'process',
    maxWorkers: 1,
    maxPending: 8,
    timeoutMs: 5000,
    metrics: true
});
export const sum = bindTask(pool, nativeSum);
const answer: number = await sum.run(new Int32Array([40, 2]));
// Keep the pool for later requests. On shutdown, await pool.close().
```

With AbsoluteJS 0.20.0-beta.507 and Compute 0.5.3 or later, leave backend
HMR enabled and run `absolute dev`. The first call builds the matching
`.rs` file in a temporary directory. Allow time for compilation in the
call timeout. Edit the sum to add one, save, and call again after the
reload message. The answer changes from 42 to 43 without restarting Elysia.

Compute watches the sibling Rust file and its TypeScript binding for each
used task. Pools in the same Compute instance share one build, and only
one compiler runs at a time. Active calls finish on the old library.
Queued calls use the version available when a worker takes them. A failed
build leaves the last working library in place. Without one, calls reject
until you correct the source. Close pools to release watchers and files.

### Generate the binding from Rust

In new single-file and Cargo tasks, edit the `compute_task!` block at
the end of the Rust source. The macro emits the native entry point and
signature together. Compute reads that signature from the compiled library
without loading foreign code in your server or executing a cross build.

```rust
compute_task! {
    fn qualifies(values: &[u16], min: u32, enabled: bool) -> bool {
        enabled && values.iter().map(|v| *v as u32).sum::<u32>() >= min
    }
}
```

```sh
bun run absolute-compute bind src/backend/nativeSum
# CI can verify the committed binding without rewriting it
bun run absolute-compute bind src/backend/nativeSum --check
```

The generated file exports `Input`, `Output` and a default task. Use the
same pool as above. TypeScript checks argument names and types, the worker
checks ranges before FFI, and Eden infers the route result.

```ts
const allowed: boolean = await pool.run(nativeSum, {
    values: new Uint16Array([20, 22]), min: 42, enabled: true
});
```

- Use one function per task and up to eight arguments. Pass a single
  argument directly, multiple arguments as a named object, or `undefined`
  for no arguments. Use ASCII identifiers of up to 64 characters.
- Scalars are `bool`, `i8`, `u8`, `i16`, `u16`, `i32`, `u32`, `i64`, `u64`,
  `f32` and `f64`. Use `bigint` for 64-bit integers and encode them
  explicitly for JSON.
- The first parameter may be a borrowed numeric slice. Pass its matching
  typed array with up to one million elements. The worker supplies the
  pointer and length directly when the remaining inputs and result are scalars.

### Strings, buffers and structured results

Use a fresh Compute 0.8 scaffold and AbsoluteJS beta.510 or later. Older
scaffolds still work for scalar tasks. See [Upgrade generated tasks](#upgrade-generated-tasks). For example, replace the final
block in the generated Rust file and run `absolute-compute bind` for that task.

```rust
compute_task! {
    struct Report { name: String, size: u32, preview: Vec<u8> }
    fn inspect(name: &str, data: Vec<u8>) -> Report {
        Report {
            name: name.to_owned(),
            size: data.len() as u32,
            preview: data.into_iter().take(16).collect()
        }
    }
}
```

```ts
const report = await pool.run(inspect, { name: 'demo', data: new Uint8Array([42]) });
const preview: Uint8Array = report.preview;
```

- Use `String` or borrowed `&str` for UTF-8, numeric `Vec<T>` for typed
  arrays and `Option<T>` for nullable values. Nested options are ambiguous
  in JavaScript and rejected. Other vectors become arrays.
- Declare named, nonrecursive structs inside the macro. Fields use the same
  types and keep their Rust names. The bridge serializes fields in order.
  Custom pointer layouts, enums and external types still need a manual binding.
- Each binary request (including its signature) and reply is limited to
  16 MiB. Non-numeric vectors share a budget of 65,536 elements per direction.
  The worker copies the result and releases Rust storage before decoding.
  These limits do not bound the task's own allocations or IPC overhead.
  Size the process budget for peak memory. Convert binary data and bigints
  explicitly at JSON boundaries.

### Share Rust types and return typed errors

Use Compute 0.10 and AbsoluteJS beta.511 or later for these types. Generate
a fresh scaffold with `bun run absolute-compute init lookup`. Save this as
`catalog.types.rs` beside `lookup.rs`.

```rust
compute_types! {
    Catalog;
    struct Item { name: String, qty: u32 }
    enum Issue { Empty, Invalid(String) }
}
```

Replace the final task block in `lookup.rs` with the following code.

```rust
include!("catalog.types.rs");

compute_task! {
    use Catalog;
    fn lookup(item: Item) -> Result<(String, u32), Issue> {
        if item.name.is_empty() { return Err(Issue::Empty); }
        if item.qty == 0 { return Err(Issue::Invalid(item.name)); }
        Ok((item.name, item.qty))
    }
}
```

Run `bun run absolute-compute bind lookup` and import the default task from
`./lookup`. Other tasks can include the same declarations. From a sibling
Cargo task's `src/lib.rs`, use `include!("../../catalog.types.rs");`.
Development watches sibling `*.types.rs` files. Commit the shared source and
regenerate every consuming binding after changing the contract.

```ts
const result = await pool.run(lookup, { name: "tea", qty: 0 });
if (result.ok) {
    const [name, qty] = result.value;
    console.log(name, qty);
} else if (result.error.kind === "Invalid") {
    console.log(result.error.value);
}
```

- Declare structs first, then enums. Unit variants become `{ kind: 'Empty' }`.
  A variant with one payload adds `value`. Use a named struct or tuple as
  that payload for multiple fields. Inline declarations also work in
  `compute_task!`. Recursive definitions are unsupported.
- Tuples of one to eight elements map to fixed TypeScript tuples. Unit
  `()` maps to `null`. Use `Result<(), Issue>` for success without data.
  `Option<()>` is ambiguous and rejected.
- Rust `Result<T, E>` maps to `{ ok: true; value: T } | { ok: false; error: E }`
  in either direction. An `Err` resolves normally, so a Queue handler decides
  which errors warrant retries. Crashes, invalid inputs and timeouts still
  reject the call. Return the union from an Elysia route for Eden narrowing.

### Large buffers and streaming

Use Compute 0.9 or newer and a process pool. For Rust, generate a fresh
0.9 scaffold, replace its final block and run `absolute-compute bind`.
The byte budget travels inside the native request. Older scaffolds only
understand the default frame format. TypeScript byte tasks work too.

```rust
compute_task! {
    fn invert(data: &[u8]) -> Vec<u8> {
        data.iter().map(|x| !x).collect()
    }
}
```

```ts
import { createPool } from '@absolutejs/compute';
import invert from './invert';

const pool = createPool({
    isolation: 'process',
    maxWorkers: 1,
    binaryMiB: 32,
    bufferedMiB: 48
});

const pixels = await pool.run(invert, new Uint8Array(24 * 1024 ** 2));
const body = pool.stream(invert, Bun.file('pixels.raw').stream());
const response = new Response(body);
```

- For algorithms that need the complete input, call `run` once. A
  `binaryMiB` setting on `run`, `bindTask` or the pool opts into private
  `Uint8Array` input **and** output, up to 1–64 MiB each. The pool setting
  applies to direct byte inputs and caps overrides. Use per-task settings
  for mixed pools. Ordinary structured Rust calls retain the 16 MiB limit.
- `bufferedMiB` defaults to 64 per pool and limits the sum of admitted
  binary input sizes across queued and running jobs. Excess work fails
  with `OVERLOADED`. Each direction sends at most one 1 MiB IPC fragment
  at a time. The worker still assembles the complete input before calling
  the task. Budget separately for caller buffers, worker copies, returned
  results and native allocations. Use process limits for hard containment.
- Use `stream` for independent transformations that give the same answer
  across arbitrary chunk boundaries. Each pull runs a separate task, in
  order, without worker affinity guarantees. Whole-file parsers, image
  codecs and stateful compression need a complete call or a dedicated
  streaming codec. Keep the pool open until consumption finishes.
- Streams have no total byte cap. Each nonempty upstream chunk must fit
  `binaryMiB` (defaults to the pool setting or 1). `chunkBytes` splits it
  into calls of at most that size, default 1 MiB. Each output must fit
  `binaryMiB`. The timeout covers each scheduled call. Pass `signal` for
  an end-to-end deadline. Consumer cancellation, pool closure and task
  failures cancel the source and release the reader.

### Optional Linux shared memory

Set `sharedMemory: true` on a process pool alongside `binaryMiB` to try
anonymous shared memory on Linux x64 or arm64. Transfers over 1 MiB can
use one unnamed tmpfs file per worker, with request and reply taking
turns. The receiver copies into private memory and releases the pages.
There is no persistent path or shared mutable JavaScript array. Smaller
messages keep the ordinary IPC path. If tmpfs is unavailable or a write
fails for lack of space, Compute falls back to acknowledged fragments.

Budget up to one additional payload in `/dev/shm` per busy worker.
The process that writes each direction can incur that memory charge.
Use streaming when reducing peak memory is the priority. With `metrics: true`,
inspect `pool.metrics().processes?.[0]?.sharedMemory` for the current worker's
successful `sentBytes` and `receivedBytes` from the parent's perspective.
Counters reset on replacement. The [benchmark](benchmarks/binary.md)
compares latency and memory with the portable transport.

Run `bun run build && bun benchmarks/binary.mjs` for the
[byte transfer benchmark](benchmarks/binary.md).

Commit the generated TypeScript with the Rust source. Exclude that file
from automatic formatting. `absolute dev` updates it after a successful
build and symbol check on a used task. `absolute-compute build` updates
the binding and local library. `bind` updates only TypeScript. Run it
before typechecking an unused or changed task. AbsoluteJS beta.509 and
later reject stale generated bindings during prepare and compile.

Hand-written bindings keep working. To migrate an older task, scaffold
a new name, move the computation into its macro block, then switch the
import. Compute refuses to replace manual or locally edited TypeScript.
Review and save any edits separately before removing a generated file
and recreating it with `bind`. Manual FFI still needs matching declarations.
The compiler and binding check are development tools outside worker cgroups.

For existing tasks, move library loading and all native calls **inside**
the handler, wrap it with `processOnly`, and bind it to a process pool.
The server still imports task modules. Top-level native initialization
or a native import from the server can still crash it. The generated
handler rejects direct calls and ordinary thread pools before loading Rust.
Queue can use the same bound task and the same reservation and metric APIs.

Each slot reuses a Bun child. A child exit rejects the active job with
`EXIT`. The scheduler can replace it for queued work. It never replays
the interrupted job. A deadline can win first, including when a crashed
child stalls in a crash reporter. That returns `TIMEOUT` and kills the
child. Cancellation also kills the child. The slot stays occupied until
exit. Make side effects idempotent before enabling external retries.

Process isolation contains native crashes. Children inherit the application's
permissions and environment. Run only trusted code. Account for each child's
memory and IPC copies. A pool budget estimates capacity and does not enforce
a hard memory limit. Process pools reject transfer lists. Thread pools remain
the default for ordinary tasks.

### Share Rust dependencies across tasks

With Compute 0.11 and AbsoluteJS 0.20.0-beta.512 or later, install Rust with
Cargo and keep related tasks in a dedicated directory.

```sh
bun run absolute-compute init src/backend/tasks/images --workspace
bun run absolute-compute init src/backend/tasks/analytics --workspace
cargo add --manifest-path src/backend/tasks/Cargo.toml itertools
```

Each task has its own Rust entry point and generated TypeScript binding.
Both use one Cargo.toml, Cargo.lock and shared.rs. Commit those files.
For example, edit images.rs and run `bun run absolute-compute bind src/backend/tasks/images`.

```rust
use absolute_compute::task;

#[task]
pub fn sum(values: &[i32]) -> f64 {
    compute_shared::total(values) as f64
}
```

For a named contract put `absolute_compute::bridge!();` before
`include!("catalog.types.rs");` and use `#[task(Catalog)]` on the public function.
The macro crate ships with Compute via a relative path into node_modules.
Install project dependencies before running Cargo. The dev server watches
shared Rust edits. Tasks reuse compiled dependencies during one build or dev
session and ship as separate libraries.

### Upgrade generated tasks

```sh
bun run absolute-compute upgrade src/backend/tasks/total --check
bun run absolute-compute upgrade src/backend/tasks/total
```

The read-only check exits nonzero when migration is needed or the task is
unsupported. Upgrade recognizes stock bridges from Compute 0.7 through 0.10,
preserves the task block and replaces the generated bridge with a macro call.
Single-file tasks join a workspace in their directory. Existing `--cargo`
projects keep their own manifest. Rerun upgrade after a Compute update to
refresh the locked bridge version. Resolution runs offline by default.
With Compute 0.11.1 or later, use these options for custom tasks or a cold Cargo cache.

```sh
bun run absolute-compute upgrade src/backend/tasks/total --preserve --check
bun run absolute-compute upgrade src/backend/tasks/total --preserve --fetch
```

- `--preserve` keeps a customized Rust bridge in place. A hand-written binding
  and its Rust source stay intact. An edited generated binding gets a leading
  comment marking it as manually maintained. Its original contents remain.
  Dev and `bind` leave manual bindings alone. Verify their FFI signatures and
  test your process pool after migration. Local bridges do not automatically
  inherit future macro changes.
- `--fetch` lets Cargo obtain missing dependencies before the offline build.
  Upgrade rejects changes to unrelated locked package versions, sources or
  checksums. Use trusted dependencies because build scripts can run locally.
  `--check` is read-only and cannot be combined with `--fetch`.

Review and commit the changes. Plain rustc and standalone Cargo scaffolds
remain available without a shared workspace.

### Use crates and multiple Rust files

With Compute 0.6.0 or later, install Rust with Cargo and scaffold a library project
beside the typed task. Keep using the same process pool and Eden routes.

```sh
bun run absolute-compute init src/backend/distinctSum --cargo
cargo add --manifest-path src/backend/distinctSum.rust/Cargo.toml itertools
```

In `distinctSum.rust/src/lib.rs`, add `use itertools::Itertools;` and change
`values.iter()` to `values.iter().unique()`. The generated TypeScript binding
stays the same. Passing `new Int32Array([20, 20, 22])` now returns 42.
Outside Absolute dev, run `bun run absolute-compute build src/backend/distinctSum`
and `bun run absolute-compute check src/backend/distinctSum`.

Commit the TypeScript file and the entire `.rust/` project, including
`Cargo.toml` and `Cargo.lock`. Choose either a sibling `.rs` or a `.rust/`
project for a given name. Builds run Cargo with `--locked` and one job.
Use `cargo add` or regenerate the lockfile after changing dependencies.
Use only trusted crates. Cargo can run build scripts with build-host privileges.

Use AbsoluteJS 0.20.0-beta.508 or later for Cargo in `absolute dev`,
`absolute prepare` and `absolute compile`. The dev process reuses a private
Cargo target directory until the last pool closes. It watches regular
`.rs`, `.toml` and `Cargo.lock` files under the task project, including
nested path dependencies. It skips links, `target`, `.git` and `node_modules`.
Restart dev after editing external dependencies or other build inputs.
Allow for dependency downloads and compilation on the first call.
Production builds start with a fresh target directory and package only
the verified shared library alongside the task code.

### Diagnose native tasks

With Compute 0.12 installed directly, run `bun run absolute doctor --compute`
in AbsoluteJS or install `bun add -d @absolutejs/doctor@^0.3.0` and run
`bun run absolute-doctor --compute` in standalone Bun projects.

Doctor looks for generated bindings, workspace tasks and manual TypeScript
tasks using the standard `export default defineTask` form with Compute and
Compute's native imports. TypeScript-only projects need no Rust tools.
Doctor checks conflicting sources, tool paths, Cargo manifests and locks,
generated file ownership and the host library header. Focused checks also
compare signatures for prebuilt-only tasks. Doctor never imports your task
or loads the native library.

Use `--compute --build` in a trusted project to compare bindings with the
current Rust source. Only an explicit single-package selection permits a
build. Even `--all` skips compilation. Doctor uses temporary output, offline
Cargo with locked dependencies and one job. Install the host toolchain and
cache dependencies first. Cargo build scripts can still run project code
with filesystem and network access. Doctor does not regenerate bindings.

For a manual `sum.ts`, supply an optional sibling `sum.abi.json` with the
signature your code expects, for example

```json
{"signature":"@absolutejs/compute:v1|sum|f64|values:&i32;"}
```

A match confirms the library's embedded Compute signature. Hand-written FFI
calls still need review. Without the declaration Doctor reports a warning.

### Target and deployment checks

Pass `--target aarch64-apple-darwin` to both `build` and `check` to select
a Rust target explicitly. Supported triples start with `x86_64-` or
`aarch64-` and end with `unknown-linux-gnu`, `unknown-linux-musl`,
`apple-darwin` or `pc-windows-msvc`. Install the matching Rust standard
library, linker and SDK or build on the target host. The CLI uses rustc
directly for a single dependency-free cdylib.

The build, check command and generated loader verify a regular file, target
name, binary format and CPU before loading. For existing thin libraries,
import `verifyNativeLibrary(path)` from `@absolutejs/compute/native`.
Headers cannot prove ABI compatibility, symbol availability or provenance.
Test on the deployment host and sign the release.

AbsoluteJS 0.20.0-beta.506 automatically builds imported scaffolded tasks
during `absolute prepare` and `absolute compile`. Install rustc on the build
host and keep the matching `.rs` beside the TypeScript task. Version beta.505
requires the manual build above. Restart existing pools after changes.
Other build tools can use `rustTaskSource(taskPath)` to find the sibling
`.rs` file or Cargo manifest and call `buildRustTask(sourcePath, target?)` from
`@absolutejs/compute/build` to get verified `{ file, bytes }` without writing
to the source tree. A standalone binary reuses its own
Bun runtime for children. No separate Rust or Bun installation is required
on the server. The host still needs any dynamically linked system libraries.

## Use with Elysia 2 and Eden

```ts
import { Elysia, t } from 'elysia';
import { compute } from '@absolutejs/compute/elysia';
import total from './total';

export const app = new Elysia()
    .use(compute({ maxWorkers: 2, maxPending: 8 }))
    .post('/total', {
        body: t.Array(t.Number(), { maxItems: 100000 })
    }, ({ body, compute, request }) =>
        compute.run(total, new Float64Array(body), { signal: request.signal })
    );
```

Eden infers the result as `{ total: number }`. The plugin closes its pool on
stop. An existing pool passed as `compute(pool)` stays caller-owned. Share one
pool per process so HTTP requests and Queue jobs use the same budget.

## Share a typed task between HTTP and Queue

Use `bindTask` when the route body and job payload match the task input.
The same pool limits all submissions. No additional threads are reserved
for a binding. A one-off call can override the timeout or timing label.

```ts
// double.ts
import { defineTask } from '@absolutejs/compute';

export default defineTask(import.meta.url, ({ n }: { n: number }) => ({
    answer: n * 2
}));
```

```ts
// server.ts
import { Elysia, t } from 'elysia';
import { bindTask, createPool } from '@absolutejs/compute';
import { createJobRegistry, defineJobs, t as schema } from '@absolutejs/queue';
import task from './double';

const pool = createPool({ maxWorkers: 2, maxPending: 8, reserveForeground: 'auto' });
const double = bindTask(pool, task, { taskName: 'double', timeoutMs: 5000 });

export const app = new Elysia().post('/double', {
    body: t.Object({ n: t.Number() })
}, ({ body, request }) => double.run(body, { signal: request.signal }));

const jobs = defineJobs({ double: schema.Object({ n: schema.Number() }) });
export const registry = createJobRegistry(jobs).on(
    'double',
    double.handler(async ({ answer }, { id, signal }) => {
        signal.throwIfAborted();
        console.log(id, answer);
    })
);
```

The handler passes Queue's signal to the worker pool and awaits the result
callback before completing the job. Its third argument is the original input.
Use the job ID for idempotent writes and honor the signal during persistence.
The binding timeout covers waiting and execution. Queue's handler deadline
covers persistence too. A callback failure reaches Queue's retry policy.
The caller owns the pool and closes it after both consumers drain.

## Reserve capacity for HTTP

Set `reserveForeground: 'auto'` on a shared pool to keep one worker slot
available to foreground calls when the process has at least two slots.
A single-slot pool continues to serve both kinds of work. The default
is zero reserved slots. An integer reserves that many slots per process.
If it covers the whole pool, background calls reject with `NO_CAPACITY`.

`bindTask(...).handler(...)` marks each Compute submission as background.
For custom handlers pass `{ background: true, signal: ctx.signal }` to
`pool.run` or the bound task's `run`. Regular calls can use every worker.
Background tasks wait when their share is busy. Eligible foreground calls
can pass them. Both use the same pending limit and timeout. A full backlog
can still reject requests when no slot is available. Reservation does not
preempt work, reserve CPU cores or change Queue leases. Keep Queue concurrency
near the background capacity to avoid holding claims while waiting.

## Adapt a different Queue payload

```ts
import { createPool } from '@absolutejs/compute';
import { createJobRegistry, defineJobs, t } from '@absolutejs/queue';
import total from './total';

const pool = createPool({ maxWorkers: 2 });
const jobs = defineJobs({ sum: t.Array(t.Number()) });
export const registry = createJobRegistry(jobs)
    .on('sum', async (values, { signal }) => {
        const result = await pool.run(total, new Float64Array(values), { signal, background: true });
        console.log(result.total);
    });
```

Stop accepting work and let your queue drain before calling `await pool.close()`.
Closing rejects queued and running jobs and waits for worker exits. Compute
never retries automatically. Keep external effects in the caller and account
for Queue retries.

## Clustered Queue deployments

Use one pool per process. By default Queue can fill every worker, so a
request can wait or receive `OVERLOADED`. For independent process lifecycles,
give it a separate pool in its own process. Set `processes` to the total
number of processes sharing the budget when launching Queue independently.
For example, two processes sharing `maxWorkers: 2` each get at most one
worker. Check `pool.stats().limit` at startup. When it is zero, pause Queue
consumption to avoid spending retries on `NO_CAPACITY`.

See the [PostgreSQL recovery and capacity tests](https://github.com/absolutejs/compute/tree/main/tests/deployment)
for the scenarios and instructions. A crash can repeat an already committed
write. Use idempotent persistence even with claim fencing.

## Monitor child processes

For a pool with `isolation: 'process'` and `metrics: true`, read
`pool.metrics().processes` or connect the existing Metrics dashboard below.
Each slot has a state, starts, unexpected exits and restarts. A restart is
the next successful spawn in the same slot after an unexpected exit.
A crash can leave a stopped slot until new work arrives. Idle retirement,
cancellation, timeout, reload and close do not count as unexpected exits.
A handler exception alone does not retire the child.

When available, `usage` contains `rssBytes`, cumulative user and system
`cpuSeconds` for the current child, and `ageSeconds` since sampling.
The parent reads Linux procfs, macOS task information or Windows process
counters on demand, even while synchronous native code is running. The
macOS and Windows bindings use Bun FFI on x64 and arm64. If access is
restricted, a reading can be absent or come from the latest startup or
reply sample. Check its age before interpreting it. RSS includes shared pages and is approximate.
No process IDs, task arguments or error strings are collected. Thread pools
and pools with metrics off omit process readings.

## Pool metrics

Enable `metrics: true` when creating a pool to track outcomes and latency
from its first call. Read `pool.metrics()` at any time. It returns a fresh
snapshot and never resets the counters. With metrics off the capacity
gauges still work and `timings` is undefined. `pool.stats()` is unchanged.

```ts
import { createPool } from '@absolutejs/compute';
import { createMetricsRegistry } from '@absolutejs/metrics';
import { computeCollector } from '@absolutejs/metrics/compute';

const pool = createPool({
    maxWorkers: 2,
    reserveForeground: 'auto',
    metrics: true
});
const registry = createMetricsRegistry();
registry.register('reports', computeCollector(pool.metrics, {
    labels: { pool: 'reports' }
}));
```

Use the same pool in your routes and Queue handlers. Use the existing
registry if your service has one. [Metrics 0.5 or later](https://github.com/absolutejs/metrics#compute-pools)
provides the collector, authenticated Elysia endpoint example and PromQL.
Compute itself has no monitoring dependency and opens no endpoint.

`backgroundLimit` is the effective per-process cap. `reservationBlocked`
means background calls are pending while the cap is reached and a slot
is otherwise free. `active` and `pending` include both workloads.
`timings` separates foreground and background outcomes and cumulative
histograms in seconds. Busy seconds count occupied worker slots, including
in-flight work, until settlement. They measure wall time, not CPU cycles.
Only fixed buckets and outcome counts are retained. Task names, arguments,
results, exceptions and URLs never enter the snapshot.

## Task timing

Pass `onTiming` to the pool or Elysia plugin. Supply a static `taskName`
when you want to group observations by task.

```ts
const pool = createPool({
    onTiming({ taskName, background, outcome, queueMs, executionMs, totalMs, busyMs }) {
        console.log({ taskName, background, outcome, queueMs, executionMs, totalMs, busyMs });
    }
});
await pool.run(total, values, { taskName: 'total' });
```

One event is scheduled for every call, including rejected submissions.
`queueMs` runs from admission after input cloning until dispatch or removal
from the queue. Rejected submissions have no queue time. `executionMs`
measures the handler inside the worker, including awaits and thrown errors.
It excludes startup, module loading and message transport. Missing replies
have no execution time. `background` identifies Queue handlers and calls
explicitly marked as background.
`totalMs` measures the call through settlement. On a worker reply,
`busyMs` measures dispatch through reply, including transport and cold
startup. The difference includes admission, cloning and waiting for a
slot. A timeout, abort, exit or rejected submission can have no reply,
so `busyMs` can be absent. Outcomes include `completed`, `failed`,
`aborted` and the pool error codes. The event excludes task paths,
inputs, outputs and exception details. Keep labels free of user data.
Observers run on the caller thread. Keep them lightweight. Their errors
are isolated, and shutdown does not wait for asynchronous exporters.

## Enforce process limits on Linux

Use Compute 0.5.2+ with Bun 1.4.2+ and a delegated cgroup v2 directory.
Keep the server in a separate leaf below that directory. Enable the
requested controllers in the parent's `cgroup.subtree_control`. Supply
the parent path from trusted deployment configuration.

```ts
import { createPool } from '@absolutejs/compute';

const parent = process.env.COMPUTE_CGROUP_PARENT;
if (!parent) throw Error('Set COMPUTE_CGROUP_PARENT');
const pool = createPool({
    isolation: 'process',
    metrics: true,
    maxWorkers: 2,
    processLimits: { parent, memoryMiB: 384, cpuPercent: 100, maxTasks: 64 }
});
// On shutdown, drain Queue and await pool.close().
```

Compute creates one private child group per pool, applies and reads back
the limits, and passes its descriptor to Bun at each spawn. It verifies
membership before sending work. The HTTP process and pending payloads
stay outside that group. Cluster replicas each have their own pool.
Use at least one positive integer limit.

- `memoryMiB` caps memory charged to the group and disables swap. An
  out-of-memory kill can reject the active call with `EXIT`.
- `cpuPercent` sets CPU bandwidth across the group. 100 allows one core
  on average, 50 allows half, and 200 allows two. Throttling can increase latency.
- `maxTasks` counts kernel tasks, including runtime threads and descendants.
  Leave room for Bun to start each worker.

Limits require process isolation on Linux. Missing delegation, inaccessible
controls and invalid settings fail setup. A failed worker launch rejects
with `STARTUP`. Compute never retries an interrupted call. These limits
constrain trusted work. They do not sandbox code with the server's privileges.
Do not leave detached descendants running. They can keep the group alive
and prevent `close()` from removing it.

With metrics enabled, `pool.metrics().processGroup` reports charged memory,
task count, OOM kills, throttled periods and task creation rejections when
available. Metrics 0.6.2+ exports those readings. The
[delegated service test](tests/processLimits.integration.ts) and
[workflow](.github/workflows/native.yml) show an isolated systemd setup.

## Capacity and failures

- The default cap is 4 workers with a 512 MiB total estimate and 128 MiB per
  worker. At construction, the pool reserves 256 MiB of available memory and
  checks CPU availability and Linux cgroup v2 limits. It divides the resulting
  cap by `ABSOLUTE_CLUSTER_WORKERS` (or explicit `processes`), rounding down.
  If fewer than one worker fits per process, runs reject with `NO_CAPACITY`.
  A separate Queue process may be preferable on a fully occupied cluster.
- These estimates guide sizing. Use `processLimits` for hard Linux pool limits.
  Bound input sizes separately. Each pool calculates its own budget.
- The default pending limit is 32 jobs per pool. Handle `ComputeError` codes
  `OVERLOADED` and `NO_CAPACITY` at your HTTP boundary, for example with 503.
  No fallback runs a task on the request thread.
- `timeoutMs` defaults to 30000 including queue time. A timeout rejects with
  `TIMEOUT`. Aborting rejects with the signal reason. Both retire a running
  worker. A native call can delay exit. A retiring worker still occupies its
  slot. Idle workers retire after `idleMs` (default 10000).
- `pool.stats()` reports limit, workers, active, pending and closed.
- Use structured-cloneable data. For large thread-pool input buffers pass
  `{ transfer: [buffer] }` to give up ownership immediately. Results are cloned.
  Only pass task definitions imported from trusted files. Never accept a
  task URL from a request. Worker threads share process privileges.
- Use a separate task module on disk. Bundlers must preserve its URL and
  package the worker entry. In an AbsoluteJS dev runtime that installs the
  Compute reload hook, successful server edits retire idle workers immediately.
  Running work finishes, then queued jobs start on fresh workers. Always close
  caller-owned pools on shutdown.

## AbsoluteJS server builds

See [Compute tasks](https://github.com/absolutejs/absolutejs#compute-tasks) for
the server build convention and deployment checks. Use the direct default
export shown above. Deploy the entire prepared directory, including hidden
files, or use the compiled executable. Keep pools in the server and task
modules free of application startup effects.

## Development

Run `bun install --frozen-lockfile`, then `bun run check` for type checks,
tests, declaration and JS output, and a smoke test of the package exports.
`bun run bench` runs sequential PBKDF2 workloads and measures the intervals
between 2 ms timer callbacks. It checks every digest. Compare job throughput
alongside the p95 interval. This measures event-loop responsiveness on the
local machine, independent of HTTP or database latency.

See [the roadmap](ROADMAP.md) for remaining integration work.

## Build tools

Use `createScheduler` from `@absolutejs/compute/scheduler` with a trusted
worker entry URL and a fixed limit. Workers receive jobs with a numeric
`id` and reply with the same id. A worker using `waitForReady` must first
send `{type: 'ready'}`. A STARTUP error means a job was never dispatched.
Callers choose the fallback policy. The scheduler handles affinity,
idle retirement, cancellation, and timing. The `@absolutejs/compute/budget`
entry exports resource detection and capacity calculation.

## License

[Business Source License 1.1](https://github.com/absolutejs/compute/blob/main/LICENSE).

## Runtime diagnostics

Save `const report = pool.diagnostics({ stallMs: 30000 })` with `await Bun.write("compute.json", JSON.stringify(report))` and run `absolute-doctor --compute --evidence compute.json` within one minute. The advisory age threshold defaults to the pool timeout and does not change per-task deadlines. A later successful task indicates progress after the last startup failure, exit or timeout. Overload and capacity refusal counts span the pool lifetime. Lazy pools can have no workers until first use.

Doctor 0.20 or later reads a local, operator-supplied snapshot. Capture it in the running process. It omits task names, payloads and error messages. Keep the file private.

## Migrating to 0.13

Every pool bounds structured results before transport. The default is 4 MiB
per reply. Set `maxReplyBytes` to a positive integer up to 64 MiB for a
different ceiling. The size includes Bun serialization overhead. Test your
largest results before upgrading. For large byte arrays use process mode
with an explicit `binaryMiB` budget or stream bounded chunks. Those calls
use their separate binary budget. Neither budget limits request objects,
worker allocations before serialization or decoded object heap size.

Oversized structured results reject with a RangeError. A handler may have
already performed a side effect. Reconcile before retrying. Error details
over 8 KiB or the structured ceiling are replaced by a generic error.
Use `sanitizeErrors: true` to suppress even small task errors.

On Linux, delegated pools now place each worker in a separate leaf under
the same pool budget. On worker exit Compute uses `cgroup.kill` for remaining
helpers and waits for the leaf to empty before reusing the slot. Enable
that interface for workloads that start subprocesses. Always await close()
and surface cleanup failures. Helpers can live between calls on a warm
worker. Uncapped processes and threads have no descendant cleanup guarantee.

## Health

`@absolutejs/compute/health` has a check for `@absolutejs/health`. Nothing to
wire: every pool records how its tasks end. Give each pool a static `name` so
the check can tell them apart (default `"pool"`).

```ts
import { createHealthChecker } from '@absolutejs/health';
import { createComputeHealthChecks } from '@absolutejs/compute/health';

const thumbnails = createPool({ name: 'thumbnails', maxWorkers: 2 });
const checker = createHealthChecker({ checks: createComputeHealthChecks() });
```

`compute_pools` judges each pool by its name. Workers that can't start
(`STARTUP`) fail at once. A worker dying mid-task (`EXIT`, a crash or a memory
limit), a task running past `timeoutMs` (`TIMEOUT`), and a full pool refusing
work (`OVERLOADED`, `NO_CAPACITY`) warn, and fail after 3 in a row or half of
at least 5. A handler throwing is the app's code, not the pool, and a caller
cancelling or the pool closing count as neither. Messages name pools and
outcome kinds only: never an input, output or error text.
