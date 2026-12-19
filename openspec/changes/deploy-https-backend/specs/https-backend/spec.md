# Spec Delta

## Purpose

Runs Buddy's desktop experience and voice processing through a remotely hosted HTTPS backend. Provider credentials remain on the server and are never delivered to the Electron client.

## ADDED Requirements

### Requirement: Electron can use a published HTTPS backend
The Electron client SHALL load Buddy from a configured backend origin and send voice requests to that origin over HTTPS without requiring a local Go service.

#### Scenario: [HTTPS-001] Desktop sends a voice turn to a published backend
- **GIVEN** Electron is configured with the HTTPS origin of a running Buddy backend
- **WHEN** the user records and submits an English utterance
- **THEN** the backend returns its transcript and Buddy reply without a local Go process

#### Scenario: [HTTPS-002] Remote non-HTTPS origin is rejected
- **WHEN** Electron is configured with a remote HTTP backend origin
- **THEN** it refuses to load that origin and reports a configuration error

### Requirement: Provider credentials stay on the backend
Speech and language provider credentials SHALL be configured only in the backend runtime and SHALL NOT be included in the Electron build, client requests, or application logs.

#### Scenario: [HTTPS-003] Backend starts with runtime provider configuration
- **GIVEN** a provider credential is supplied to the backend at runtime
- **WHEN** the backend processes a voice request
- **THEN** the provider credential is used server-side and is absent from client assets and responses

#### Scenario: [HTTPS-004] Backend has no provider credential
- **WHEN** the backend starts without a required speech provider credential
- **THEN** it remains available for health checks and returns a clear service error for speech processing without exposing a credential

### Requirement: Production backend includes audio decoding support
The production backend SHALL include `ffmpeg` so submitted supported audio can be validated and processed in its deployment environment.

#### Scenario: [HTTPS-005] Deployed backend processes supported audio
- **GIVEN** the production image is running with its provider configuration
- **WHEN** it receives a supported recorded utterance
- **THEN** audio validation and transcription can run without a host-installed `ffmpeg`
