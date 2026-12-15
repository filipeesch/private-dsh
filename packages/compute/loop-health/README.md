---
description: "Continuous local event-loop delay, heap, RSS, and major-GC monitoring with rotating windows and a single local warning per slow window."
kind: "package-reference"
---

# @deepseek-ai/dsh-loop-health

English | [中文](README.zh.md)

## Summary

`dsh-loop-health` provides `ctx.loopHealth`, a process-local monitor that continuously measures event-loop delay percentiles, heap used, resident set size, and major-GC time over rotating windows. Code can read the latest window and recent history through `snapshot()`, and each closed window whose p99 exceeds the configured threshold writes one warning to the local log. It opens no listener and transmits nothing off the machine; use it to expose freezes without attaching a profiler.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the plugin in a Host profile; it samples automatically and is unref'd so it does not keep a process alive:

```yaml
- id: loop-health
  name: '@deepseek-ai/dsh-loop-health'
  config:
    resolutionMs: 10
    windowMs: 10000
    windowCount: 6
    warnP99Ms: 100
```

| Field | Default | Meaning |
|---|---|---|
| `resolutionMs` | `10` | Sampling resolution in milliseconds |
| `windowMs` | `10000` | Closed-window length in milliseconds |
| `windowCount` | `6` | Number of closed windows retained in `snapshot().windows` |
| `warnP99Ms` | `100` | p99 threshold that logs one warning per closed window |

`snapshot()` returns the current open window plus retained closed windows, each carrying `count`, `minMs`, `meanMs`, `p50Ms`, `p90Ms`, `p99Ms`, `maxMs`, `heapUsedBytes`, `rssBytes`, and `majorGcMs`. After its owning context is disposed, `snapshot()` returns `undefined` and sampling has stopped. On a platform whose `node:perf_hooks` has no `monitorEventLoopDelay`, such as the browser preview Worker, the service activates without sampling, logs one info line, and `snapshot()` always returns `undefined`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The monitor enables a `perf_hooks` event-loop delay histogram at `resolutionMs`, observes `gc` performance entries to sum major-GC durations, and closes one window on an unref'd interval of `windowMs`. Closing a window resets the histogram and GC accumulator. Disposal clears the interval and disables the histogram and observer.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Compute subsystem](../../../docs/subsystems/compute.md) — `LoopHealthWindow`, `LoopHealthSnapshot`, and the `ctx.loopHealth` API.
- [Worker pool](../worker-pool/README.md) — moving CPU-bound work off the main thread.

-----

<a id="model-experience"></a>
## Model Experience

None, as the monitor exposes only local measurements and no tool, prompt section, or model-visible text.

#### KV Cache effect

None; readings never alter provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Measurements are process-local and in-memory; readings are not persisted across restarts or exported over the wire.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
