# Rust byte transfer benchmark

Run `bun run build && bun benchmarks/binary.mjs` from the Compute checkout.
The script compiles the generated Rust byte inverter once and creates a
fresh parent and one process worker for each row. One warm-up precedes six
timed iterations. Whole calls allocate the input and return a new array.
Streaming produces independent 1 MiB chunks on demand and consumes each
immediately. Both include data creation, IPC and output verification.

## Compute 0.10 measurements

Linux x64, Bun 1.4.4, 160% CPU quota, 1,250 MiB cgroup ceiling, swap
disabled. Each cell is the median of three separate runs on a shared
development machine. Results vary with host load and garbage collection.
Each shared row checks the worker's byte counters in both directions and
omits the result if any call fell back to fragments.

| Input | Mode | Median ms | MiB/s | Sampled peak RSS MiB | Extra tmpfs ceiling MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| 8 MiB | Ordinary | 149.2 | 49 | 304 | 0 |
| 8 MiB | Bounded IPC | 201.0 | 42 | 277 | 0 |
| 8 MiB | Shared memory | 90.6 | 90 | 286 | 8 |
| 8 MiB | Stream | 103.7 | 70 | 118 | 0 |
| 24 MiB | Bounded IPC | 519.8 | 49 | 529 | 0 |
| 24 MiB | Shared memory | 268.6 | 90 | 574 | 24 |
| 24 MiB | Stream | 303.9 | 78 | 121 | 0 |

The three 24 MiB latency pairs (bounded IPC / shared, ms) were
574.4 / 315.6, 414.2 / 268.6 and 519.8 / 220.2. Shared memory reduced
latency in each pair. Streaming had the lowest sampled memory.
The extra tmpfs column bounds the anonymous file separately from RSS.
It can peak at a different time. Summing both peaks gives a conservative
estimate for those two components alone. Worker allocations, concurrency
and container quotas still need testing in the target environment.

## Compute 0.9 baseline

Linux x64, Bun 1.4.4, 160% CPU quota, 950 MiB cgroup ceiling, swap disabled.

| Input | Mode | Median ms | MiB/s | Sampled peak RSS MiB |
| --- | --- | ---: | ---: | ---: |
| 8 MiB | Ordinary | 35.8 | 226 | 317 |
| 8 MiB | Bounded | 44.3 | 168 | 265 |
| 8 MiB | Stream | 36.0 | 202 | 120 |
| 24 MiB | Bounded | 245.9 | 98 | 491 |
| 24 MiB | Stream | 210.1 | 113 | 119 |

Ordinary Rust frames cannot carry 24 MiB. RSS sums parent and worker samples
at roughly 5 ms intervals and after each result. It can miss short peaks and
count shared pages twice. These measurements include runtime and allocator
overhead. They describe one local run and vary with scheduling and GC.
Streaming saves memory when both producer and consumer work incrementally.
Collecting all output or keeping the full input changes the comparison.
