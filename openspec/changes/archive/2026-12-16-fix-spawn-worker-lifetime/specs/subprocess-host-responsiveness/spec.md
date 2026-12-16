# Spec Delta

## ADDED Requirements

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
