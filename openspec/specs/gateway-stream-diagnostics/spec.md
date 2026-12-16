# gateway-stream-diagnostics Specification

## Purpose

Makes a slow synchronous stream-frame serialization in the gateway attributable to an endpoint so the offending producer can be fixed from a later profile.

## Requirements

### Requirement: Slow frame serialization is reported per endpoint
When serializing one stream frame takes longer than 50 ms, the gateway MUST log one warning naming the endpoint and the frame size in bytes, at most once per endpoint per minute, and MUST NOT change the frame content, order, or delivery.

#### Scenario: A large frame is serialized
- **WHEN** an endpoint emits a frame whose serialization takes 120 ms
- **THEN** one warning names that endpoint and the byte size and the frame is delivered unchanged

#### Scenario: Repeated slow frames
- **WHEN** the same endpoint emits ten slow frames within one minute
- **THEN** exactly one warning is logged for it in that minute

#### Scenario: Frames are fast
- **WHEN** serialization takes less than 50 ms
- **THEN** no warning is logged
