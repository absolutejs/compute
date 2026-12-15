# Rust byte transfer benchmark

Run `bun run build && bun benchmarks/binary.mjs` from the Compute checkout.
The script compiles the generated Rust byte inverter once and creates a
fresh parent and one process worker for each row. One warm-up precedes six
timed iterations. Whole calls allocate the input and return a new array.
Streaming produces independent 1 MiB chunks on demand and consumes each
immediately. Both include data creation, IPC and output verification.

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
