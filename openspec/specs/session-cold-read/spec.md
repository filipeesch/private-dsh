# session-cold-read Specification

## Purpose

Keeps reading a persisted Session log from stalling the Host main thread or retaining unbounded memory, while returning exactly the events the log stores.

## Requirements

### Requirement: Cold log decoding yields within a time budget
Decoding a persisted Session log on the main thread MUST NOT run synchronously for longer than a configured slice budget before yielding to the event loop, and the default budget MUST keep each slice at or below 16 ms on the reference machine.

#### Scenario: A large log is read without a worker
- **WHEN** a 35 MB compressed log with 13,813 events is read with the worker path disabled
- **THEN** no synchronous run attributable to the read exceeds 16 ms and the returned events equal those of an unsliced read

#### Scenario: The slice budget is invalid
- **WHEN** the configured slice budget is not a positive finite number
- **THEN** configuration loading fails with a message naming the field

### Requirement: Large logs decode off the main thread
A log whose compressed size exceeds a configured threshold MUST be decoded and parsed in a worker thread, and events MUST reach the main thread in bounded batches so that no single transfer blocks the main thread beyond the slice budget.

#### Scenario: A log above the threshold is read
- **WHEN** a log larger than the threshold is opened for reading
- **THEN** the main-thread CPU time for the read is at most 200 ms for the 35 MB reference log and the event order and content match the sliced main-thread read

#### Scenario: A read is cancelled mid-transfer
- **WHEN** the caller aborts while batches are arriving
- **THEN** the read rejects with the abort reason, the worker is released, and no later batch is delivered

#### Scenario: The worker cannot start or fails
- **WHEN** the worker fails to start or ends abnormally
- **THEN** the read reports a typed failure naming the cause and does not return partial events as a complete log

### Requirement: Stored-log validation is unchanged
The worker and sliced paths MUST apply the same header, torn-tail, event-type, and relationship validation as the existing reader, and MUST produce the same frozen shared event state.

#### Scenario: A log has a torn final frame
- **WHEN** a log ends inside a Zstandard frame
- **THEN** the complete records are recovered and the truncation point is reported identically on both paths

#### Scenario: A log contains an unknown required event type
- **WHEN** the log holds an event type this harness does not know and that is not ignorable
- **THEN** the read fails with the existing unsupported-format error

### Requirement: The cold observation cache is bounded by bytes
The cold prepared-Session cache MUST support a byte bound in addition to the entry-count bound, MUST evict least-recently-used unpinned entries until both bounds hold, and MUST NOT evict an entry pinned by an active lease.

#### Scenario: Two large logs exceed the byte bound
- **WHEN** unpinned cached observations together exceed the configured byte bound
- **THEN** the least recently used unpinned entries are evicted until the total is within the bound

#### Scenario: A pinned entry exceeds the bound
- **WHEN** a leased observation alone exceeds the byte bound
- **THEN** it remains readable for the lease lifetime and is evicted after release

### Requirement: Persisted reads deliver frozen events without per-event cloning
Reads of persisted Sessions through `session-query` MUST return the frozen shared events held by the observation, and MUST keep returning detached copies of headers.

#### Scenario: A persisted session is read
- **WHEN** a persisted Session with 13,813 events is read through `session-query`
- **THEN** the call performs no per-event structured clone and the returned events cannot be mutated

#### Scenario: A live session is read
- **WHEN** a live Session is read
- **THEN** the returned events remain a detached snapshot unaffected by later appends
