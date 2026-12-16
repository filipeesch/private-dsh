# subprocess-host-responsiveness Specification

## Purpose

Keeps process-spawn and process-exit bookkeeping from occupying the Host main thread, so a loaded machine or many surviving children do not stall every active conversation.

## Requirements

### Requirement: Exit observation does not probe a live process group
The managed-range exit observer MUST NOT signal-probe a process group while the group leader has not settled, and MUST NOT run more than one liveness sweep at a time per subprocess provider.

#### Scenario: A long-running command is active
- **WHEN** a command runs for ten seconds and its leader has not exited
- **THEN** no group liveness probe is issued for it during those ten seconds

#### Scenario: Several groups survive their leaders
- **WHEN** nine groups outlive their leaders
- **THEN** one shared sweep probes every pending group and exactly one sweep timer is pending between sweeps

### Requirement: Probe cadence is proportional to probe cost
After a sweep that took `d` ms the next sweep MUST start no earlier than the larger of 15 ms and 19 times `d`, so exit observation uses at most 5% of main-thread time.

#### Scenario: Probes are slow under load
- **WHEN** a sweep over nine four-member groups takes 20 ms
- **THEN** the next sweep starts at least 380 ms later

#### Scenario: Probes are fast
- **WHEN** a sweep takes less than 1 ms
- **THEN** the next sweep starts at least 15 ms later

### Requirement: Exit and termination semantics are unchanged
`waitForExit` MUST resolve only when the managed range is empty, MUST honor its abort signal, and termination MUST still send the termination request, escalate to a forceful kill after the grace period, and be immediate at Host exit.

#### Scenario: A survivor outlives its leader
- **WHEN** a descendant keeps the group alive after the leader exits
- **THEN** `waitForExit` stays pending until the descendant exits or the signal aborts

#### Scenario: A child ignores the termination request
- **WHEN** a child does not exit within its grace period
- **THEN** it is killed forcefully before the owning provider finishes disposing

### Requirement: Collected-output spawns do not block the main thread
On POSIX platforms that use the fallback containment mode, a spawn whose standard streams are ignored or collected MUST start its child from a worker thread, MUST keep output collection, spill, cancellation, grace escalation, and exit reporting on the owning provider, and MUST start the child on the main thread with one warning when the worker is unavailable.

#### Scenario: A command runs through the worker
- **WHEN** a command writes to standard output and exits with status 3
- **THEN** the collected output and exit status are identical to a main-thread spawn

#### Scenario: A spawn is aborted before the child starts
- **WHEN** the abort signal fires while the worker is starting the child
- **THEN** the call rejects with the abort reason and no child process survives

#### Scenario: The worker cannot start
- **WHEN** the worker fails to start
- **THEN** the command still runs on the main thread and one warning names the cause

#### Scenario: Spawn stalls under CPU contention
- **WHEN** 40 spawns run while the machine has more runnable processes than cores
- **THEN** the Host main-thread timer gap p99 during the spawns is at most 25 ms on the reference machine

### Requirement: A worker-spawned command is not limited by the worker pool call timeout
A command started through the spawn worker MUST run until it exits, is cancelled through its abort signal, or is terminated by its owner, regardless of the worker pool's default call timeout. Its collected output and exit status MUST equal those of a main-thread spawn of the same command.

#### Scenario: A command outlives the pool call timeout
- **WHEN** the worker pool call timeout is 1 s and a command that prints `start`, sleeps 3 s, and prints `end` is spawned through the worker
- **THEN** the command exits with status 0 and its collected standard output is `start\nend\n`, identical to the main-thread spawn

#### Scenario: A long command through the shell executor
- **WHEN** the shell executor composed with the worker pool runs a command longer than the pool call timeout and shorter than its own timeout
- **THEN** the result has exit status 0, the complete output, and no timeout marker

#### Scenario: The command timeout still applies
- **WHEN** the shell executor's own timeout elapses while the worker streams the child
- **THEN** the command is terminated through the group, the result reports the shell timeout, and no live process of the group remains

### Requirement: A stopped or failed worker stream leaves no live process group
When the owning provider stops a worker-spawned command, it MUST end the process group and wait for the leader's exit report before the worker stream is released, so the leader is reaped. When the stream fails after the child started, the provider MUST kill the whole process group and reject the command with the failure.

#### Scenario: Abort of a running command with a descendant
- **WHEN** the abort signal fires while a worker-spawned shell with a background descendant is running
- **THEN** the command settles, the descendant is not alive, and no defunct child of the Host remains after the group is observed empty

#### Scenario: The stream fails after the child started
- **WHEN** the worker stream rejects after reporting the child's pid
- **THEN** the command rejects with that failure and no process of the child's group is alive

### Requirement: Spawn worker concurrency is configurable and a full worker set falls back to the main thread
The local subprocess provider MUST accept a validated `spawnWorkers` setting (a positive integer, default 2), start no more spawn workers than that, and give each running worker-spawned command one worker. A spawn that finds every worker occupied by a still-running command MUST start on the main thread instead of waiting for a worker.

#### Scenario: Long commands hold fewer workers than the limit
- **WHEN** `spawnWorkers` is 2 and one long command is running
- **THEN** the next collected-output spawn starts through the second worker, not the main thread

#### Scenario: Every worker is occupied
- **WHEN** `spawnWorkers` is 2 and two long commands are running
- **THEN** a third collected-output spawn starts on the main thread within 2 s and completes with the same output as a worker spawn

#### Scenario: An invalid worker count
- **WHEN** `spawnWorkers` is 0, negative, fractional, or not a number
- **THEN** the provider fails to load with an error that names `spawnWorkers`
