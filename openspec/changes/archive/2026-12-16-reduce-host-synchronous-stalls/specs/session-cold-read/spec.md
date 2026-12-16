# Spec Delta

## ADDED Requirements

### Requirement: Relationship validation runs in budgeted slices
Validation of stored lifecycle and delivery relationships at the end of a cold read MUST NOT run synchronously for longer than the configured slice budget on either the main-thread path or the worker path, and MUST produce the same accept or refuse outcome as an unsliced validation.

#### Scenario: A log has many compactions
- **WHEN** a log with 131 compaction spans and 13,813 events is read on either path
- **THEN** no synchronous run attributable to relationship validation exceeds 16 ms on the reference machine and the returned events equal an unsliced read

#### Scenario: A relationship is invalid
- **WHEN** a log holds a compaction whose shadowed sequence list does not match the current surface
- **THEN** the read fails with the same error as before slicing

#### Scenario: A read is cancelled during validation
- **WHEN** the caller aborts while validation is between slices
- **THEN** the read rejects with the abort reason and no events are returned

### Requirement: Mid-sized logs decode off the main thread by default
The default worker threshold MUST be 1 MiB of compressed bytes, and the threshold remains configurable as a positive safe integer.

#### Scenario: A 1.2 MiB log is read with defaults
- **WHEN** a 1.2 MiB log is opened for reading with no threshold configured
- **THEN** it is decoded through the worker and the events equal a main-thread read

#### Scenario: A 0.8 MiB log is read with defaults
- **WHEN** a 0.8 MiB log is opened for reading with no threshold configured
- **THEN** it is decoded on the main thread in budgeted slices

### Requirement: The cold observation cache defaults to a smaller byte bound
The default estimated byte bound of the cold prepared-Session cache MUST be 64 MiB.

#### Scenario: Defaults are loaded
- **WHEN** session-query loads with no cache byte bound configured
- **THEN** the effective bound is 67,108,864 estimated bytes
