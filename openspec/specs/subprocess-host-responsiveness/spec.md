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
