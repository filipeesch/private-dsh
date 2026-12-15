# worker-pool Specification

## Purpose

Lets plugins run CPU-bound functions in a small bounded set of worker threads through a public service, with cancellation, limits, ordering, and typed failures.

## Requirements

### Requirement: A plugin obtains a named pool from the public service
The worker-pool service MUST let any plugin create a named pool from a worker module URL it owns, without registering code in the Host and without using private APIs, and MUST release the pool's workers when the owning context is disposed.

#### Scenario: A plugin runs a handler
- **WHEN** a plugin creates a pool for its own worker module and runs an exported function with a JSON input
- **THEN** the function result is returned to the caller

#### Scenario: The owning context is disposed
- **WHEN** the context that created a pool is disposed
- **THEN** its workers terminate and pending calls reject with a disposed error

### Requirement: Pool size and memory are bounded
A pool MUST NOT start more workers than its configured size, the sum over all pools MUST NOT exceed a configured global ceiling, each worker MUST run with the configured memory limits, and the queue MUST be bounded.

#### Scenario: More calls than workers
- **WHEN** more calls arrive than the pool has workers
- **THEN** the extra calls wait in the queue and start in arrival order as workers free

#### Scenario: The queue is full
- **WHEN** a call arrives while the queue is at its limit
- **THEN** it rejects immediately with a queue-full error

#### Scenario: A handler exhausts its memory limit
- **WHEN** a worker exceeds its memory limit
- **THEN** the call rejects with an out-of-memory error and the worker is replaced

### Requirement: Calls are ordered and can be serialized by key
Calls MUST start in submission order, and calls that share a key MUST NOT run concurrently and MUST complete in submission order.

#### Scenario: Two calls share a key
- **WHEN** two calls with the same key are submitted while a second worker is idle
- **THEN** the second call starts only after the first settles

### Requirement: Calls are cancellable
A call MUST reject with an abort error when its `AbortSignal` aborts, a queued call MUST leave the queue without running, and a running call MUST release its worker by terminating and replacing it.

#### Scenario: A queued call is aborted
- **WHEN** a queued call's signal aborts
- **THEN** the call rejects, never starts, and the queue length decreases

#### Scenario: A running call is aborted
- **WHEN** a running call's signal aborts
- **THEN** the call rejects and later calls run on a fresh worker

### Requirement: Failures are typed
Every failure MUST be a coded error that distinguishes abort, timeout, queue-full, worker-crash, out-of-memory, handler failure, and disposal, and a handler failure MUST preserve the handler error's code and message.

#### Scenario: A handler throws a coded error
- **WHEN** a handler throws an error with a code
- **THEN** the caller receives a handler-failure error carrying that code and message

#### Scenario: A call exceeds its timeout
- **WHEN** a call runs longer than its timeout
- **THEN** it rejects with a timeout error and the worker is replaced

### Requirement: Streams deliver bounded batches with backpressure
A streaming call MUST deliver results in batches of at most the requested size, MUST NOT let the worker run ahead of the consumer by more than a bounded number of batches, and MUST support cancellation.

#### Scenario: A slow consumer
- **WHEN** the consumer reads batches more slowly than the worker produces them
- **THEN** the worker pauses at the bound and memory held in flight stays bounded

### Requirement: The pool opens no network access
The pool MUST NOT start any network listener or outbound connection of its own.

#### Scenario: The private distribution audit runs
- **WHEN** `pnpm run verify-private-distribution` runs with the new packages present
- **THEN** it passes
