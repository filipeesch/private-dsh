# prompt-step-reuse Specification

## Purpose

Avoids recomputing and duplicating unchanged tool-SDK and system-prompt text on every agent step while keeping every model request identical to what a full recomputation would send.

## Requirements

### Requirement: Reused prompt text is byte-identical
When the registered tools, program format, and prompt inputs have not changed between two agent steps, the tool-SDK section and the assembled system prompt MUST be identical byte for byte to a full recomputation, and the session log and model request MUST be unchanged.

#### Scenario: Two steps with unchanged inputs
- **WHEN** two consecutive steps of one agent run with the same tools and prompt inputs
- **THEN** both model requests carry the same system text and the recorded request equals the one a full recomputation would produce

### Requirement: Reuse is invalidated by any input change
Any change to the registered tool set, a tool schema, the program format, a prompt section, or a prompt variable MUST cause the next step to recompute.

#### Scenario: A tool is registered between steps
- **WHEN** a tool is registered after one step
- **THEN** the next step's SDK section includes that tool

### Requirement: Agents share one copy of unchanged text
Agents whose prompt inputs are equal MUST NOT each retain a separate copy of the rendered tool-SDK text.

#### Scenario: Many agents with equal inputs
- **WHEN** six agents run with the same tools and prompt inputs
- **THEN** a heap sample shows a single retained rendered tool-SDK string rather than one per agent
