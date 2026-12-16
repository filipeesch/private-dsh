# session-log-lookup Specification

## Purpose

Makes locating a persisted Session log cost a small, bounded number of filesystem operations so frequent opens do not scale with the number of project directories.

## Requirements

### Requirement: Lookup cost is independent of the project count
Locating the current log of a Session id whose directory was seen in this process MUST perform at most one directory listing, and MUST NOT probe the legacy flat-file layout per project.

#### Scenario: A known Session is opened repeatedly
- **WHEN** a Session in a root with 160 project directories is opened twice
- **THEN** the second lookup performs at most one directory listing

#### Scenario: A Session is not in the cache
- **WHEN** a Session id has not been seen by this process
- **THEN** the lookup scans all project directories once and caches the match

### Requirement: Stale lookups fall back to the full scan
When the cached directory no longer holds the Session, the lookup MUST fall back to the full scan, update the cache, and return the same result as an uncached lookup.

#### Scenario: A Session directory moved
- **WHEN** a cached Session directory is removed and the Session appears in another project directory
- **THEN** the lookup finds it there and later lookups use the new directory

### Requirement: Layout and uniqueness checks are preserved
A flat legacy artifact in any project MUST still be refused with the legacy-layout error once per process before any Session is located, and a Session id present in more than one project directory MUST be reported as a duplicate by a full scan.

#### Scenario: A legacy flat artifact exists
- **WHEN** the backend first reads a root that contains a legacy flat artifact
- **THEN** the read fails with the legacy-layout error

#### Scenario: Two project directories hold one id
- **WHEN** a full scan finds the same Session id in two project directories
- **THEN** the lookup fails with the duplicate-id error
