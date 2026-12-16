# live-tool-result-retention Specification

## Purpose

Bounds the live copy of tool results kept for trajectory inspection so file-edit results with whole file contents cannot grow the Host heap without limit.

## Requirements

### Requirement: Live results are bounded by bytes per Session
`SessionToolResults` MUST evict the oldest retained results of a Session until their serialized size is at most the configured per-Session byte bound (default 8 MiB), measured as UTF-8 JSON bytes at insertion.

#### Scenario: Results exceed the Session bound
- **WHEN** results totaling 12 MiB are added to one Session with an 8 MiB bound
- **THEN** the oldest results are evicted until at most 8 MiB remain and the most recent result is retained

#### Scenario: A multibyte result is measured
- **WHEN** a result of 1,000 three-byte characters is added
- **THEN** it counts as at least 3,000 bytes

### Requirement: Live results are bounded globally
The service MUST also bound the total retained bytes across all Sessions (default 48 MiB) and evict the globally oldest retained result first.

#### Scenario: Several Sessions fill the global bound
- **WHEN** nine Sessions each hold 7 MiB
- **THEN** the oldest results are evicted until the total is at most 48 MiB

### Requirement: An oversized result is not retained
A result larger than the per-Session bound MUST NOT be retained, and inspecting it MUST report it unavailable, exactly like an evicted result.

#### Scenario: One result exceeds the bound
- **WHEN** a single 9 MiB result is produced with an 8 MiB bound
- **THEN** inspection of that result reports `available: false` and other results of the Session are unaffected

### Requirement: Eviction and disposal release retained bytes
Eviction, Session disposal, and service disposal MUST release the bytes they free so later results are not evicted for bytes already released, and followers of an evicted result MUST be notified.

#### Scenario: A Session is disposed
- **WHEN** a Session holding 6 MiB is disposed
- **THEN** its bytes no longer count toward the global bound and its followers are notified

#### Scenario: Configuration is invalid
- **WHEN** a byte bound is not a positive safe integer
- **THEN** configuration loading fails naming the field
