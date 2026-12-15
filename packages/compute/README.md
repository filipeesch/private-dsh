---
description: "The compute group map: plugin-usable worker-thread pools and continuous event-loop health monitoring for local diagnosis."
kind: "package-group"
---

# compute/

English | [中文](README.zh.md)

## Summary

The compute group provides process-local execution and health primitives that plugins use without private Host access. `dsh-worker-pool` moves CPU-bound work onto bounded worker threads with cancellation, limits, ordering, and typed failures. `dsh-loop-health` measures event-loop delay, heap, RSS, and major-GC time over rotating windows and writes slow-window warnings to the local log. Neither package opens a network listener or sends data off the machine.

## Table of Contents

- [Packages](#packages)
- [Related documentation](#related-documentation)
- [Dev Note](#dev-note)

-----

<a id="packages"></a>
## Packages

| Package | Responsibility | ctx key |
|---|---|---|
| [`worker-pool`](worker-pool/README.md) | Bounded worker-thread pools over a plugin-owned worker module | `ctx.workerPool` |
| [`loop-health`](loop-health/README.md) | Rotating event-loop delay, memory, and major-GC monitor | `ctx.loopHealth` |

-----

<a id="related-documentation"></a>
## Related documentation

- [Compute subsystem](../../docs/subsystems/compute.md) — worker-pool and loop-health types, API, and service behavior.
- [Architecture package map](../../docs/architecture.md) — package groups and extension points.

-----

<a id="dev-note"></a>
## Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
