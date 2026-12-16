# skill-watcher-lifetime Specification

## Purpose

Prevents long-lived file watchers created for skill discovery from retaining the Agent or Session that happened to trigger them, so a finished Agent's memory can be reclaimed.

## Requirements

### Requirement: Watchers do not inherit the initiating Agent
Every filesystem watcher that the skill provider creates MUST be created without the initiating Agent in its asynchronous context, regardless of which Agent requested the root.

#### Scenario: A watcher is created for a missing skill root
- **WHEN** an Agent's turn causes an ancestor poll watcher to be created for a skill root that does not exist
- **THEN** after the Agent and its Session are disposed and garbage is collected, the Agent is no longer reachable from the watcher

#### Scenario: A watcher is created for an existing skill root
- **WHEN** an Agent's turn causes a native watcher to be created for an existing skill root
- **THEN** after the Agent and its Session are disposed and garbage is collected, the Agent is no longer reachable from the watcher

### Requirement: Watcher behavior is unchanged
Watchers MUST keep reporting skill additions, changes, removals, and root appearance or disappearance, MUST survive the disposal of the Agent that created them, and MUST close when the provider is disposed.

#### Scenario: The creating Agent ends
- **WHEN** the Agent that created a watcher is disposed and a skill file is then added
- **THEN** the skill catalog still updates

#### Scenario: The provider is disposed
- **WHEN** the provider is disposed
- **THEN** all its watchers are closed
