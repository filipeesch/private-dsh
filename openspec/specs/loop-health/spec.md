# loop-health Specification

## Purpose

Makes Host main-thread stalls visible through a local, continuously available event-loop delay measurement instead of a manual profile.

## Requirements

### Requirement: Event-loop delay is measured continuously
The monitor MUST sample event-loop delay at a configured resolution and expose, for a sliding window, the count, minimum, mean, p50, p90, p99, and maximum delay in milliseconds together with heap used, resident set size, and major-GC time over that window.

#### Scenario: The loop is blocked for a known time
- **WHEN** the main thread is blocked for 200 ms while the monitor is enabled
- **THEN** the current window reports a maximum delay of at least 190 ms

#### Scenario: The loop is idle
- **WHEN** the main thread is idle for a full window
- **THEN** the reported p99 is within the sampling resolution plus scheduling noise

### Requirement: Slow windows are reported locally
When a window's p99 exceeds a configured limit the monitor MUST write one warning to the local log with the window figures, MUST NOT write more than one warning per window, and MUST NOT transmit anything outside the process.

#### Scenario: A window exceeds the limit
- **WHEN** a window's p99 exceeds the configured limit
- **THEN** exactly one local warning with that window's figures is written

### Requirement: The monitor is configurable and stops with its owner
Resolution, window length, window count, and the warning limit MUST be validated configuration, and the monitor MUST stop sampling and release its histogram when its context is disposed.

#### Scenario: Invalid configuration
- **WHEN** the window length is not a positive integer number of milliseconds
- **THEN** loading fails with a message naming the field

#### Scenario: The owner is disposed
- **WHEN** the owning context is disposed
- **THEN** sampling stops and later reads report no active window
