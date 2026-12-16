# Agent Note: Watchers and long-lived resources outside Agent async contexts and byte-bounded live tool results

Status: implemented

English | [中文](<2026-12-16-host-synchronous-stalls.zh.md>)

## Problem

A live Host profile showed the main thread stalled by synchronous work and a heap dominated by retained strings. Two retention paths were not explained by the Session log itself. First, skill-directory watchers were created inside the async context of whichever Agent first retained a skill root; Node's async-context frame kept that Agent, its Session, and its log reachable for as long as the watcher lived, even after the Agent finished and its Session was disposed. Second, live tool results kept for trajectory inspection retained whole-file `before` and `after` strings from `apply_patch` without any byte bound, so a Session with many large edits retained hundreds of megabytes; that live copy is the only source for those values because the Session log records only rendered `content` and `meta`.

## Decision

Skill-directory watchers are created through `ctx.agents.withoutInitiator` when the optional `agents` service is present, covering both the Chokidar root watcher and the missing-root `fs.watchFile` ancestor watcher. The wrapper clears only initiator attribution: discovery, filtering, invalidation, root replacement, and provider teardown are unchanged, and a watcher still survives the disposal of the Agent that happened to request its root. Any future long-lived watcher or shared resource created on demand must start outside the initiating Agent's async context so its lifetime cannot pin the initiator.

`SessionToolResults` bounds retained live results by bytes in addition to count. Each stored result records its UTF-8 JSON size at insertion; `maxBytesPerSession` defaults to 8 MiB and `maxBytesTotal` to 48 MiB, both validated as positive safe integers. When either bound is exceeded, the oldest retained results are evicted until both bounds hold, with per-Session and global insertion order; a result larger than the Session bound is not retained and inspects as unavailable. Committing a pending PTC result re-keys it to its event sequence without changing its measured size. Session unload and service disposal release their counted bytes and notify followers. Values are never re-read from the Session log because that log does not contain `before`/`after`; persisting them would change the Session format.

## Alternatives considered

**Create watchers at plugin activation.** Rejected because skill roots are discovered per working directory on demand; watching every root eagerly would hold paths the process never uses and still require root adds during a Session.

**Raise the worker or read thresholds instead of fixing retention.** Rejected because threshold changes bound a single synchronous run, not memory retained for the lifetime of a watcher or a live Session.

**Re-read tool result values from the persisted log.** Rejected because `tools/result` stores only rendered content and metadata, not the structured `before`/`after` fields. Adding them to the log would change a persisted format and require a format-version decision outside this change.

**Bound live results by count only.** Rejected because a single `apply_patch` result can contain several megabytes; one thousand retained results can exceed the byte ceiling by orders of magnitude.

## Consequences

Watchers keep their behavior across Agent disposal and still close on provider disposal, while finished Agents and their Sessions can be garbage-collected. Live trajectory inspection stays available for recent results, including a single large edit, within the byte bounds; older or oversized values report unavailable while rendered content remains available from the log. The byte measurement adds one serialization per stored result at insertion, and eviction removes the oldest live inspection values earlier than the count bound alone would.
