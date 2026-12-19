# Spec Delta

## Purpose

Lets users practise English from a browser using Buddy's published HTTPS service, account access, and browser-managed microphone permission.

## ADDED Requirements

### Requirement: Buddy opens as a browser client over HTTPS
Buddy SHALL serve its conversation interface at the published HTTPS backend origin so the user can sign in and practise without installing Electron or running Go on the client computer.

#### Scenario: [WEB-001] User opens Buddy in a browser
- **WHEN** a user opens the published Buddy HTTPS link in a supported desktop browser
- **THEN** the conversation interface loads and can use the account-access flow from task 19

### Requirement: Browser voice turns use the shared backend
Buddy SHALL send browser recordings to the same HTTPS voice backend used by Electron and display the transcript and reply returned by that backend.

#### Scenario: [WEB-002] Browser submits a voice turn
- **GIVEN** Buddy is open from the published HTTPS origin and microphone access is allowed
- **WHEN** the user records and submits an English utterance
- **THEN** the backend transcribes the recording, generates a reply using the conversation history, and the browser displays that transcript and reply without a local Go process

#### Scenario: [WEB-003] Browser uses the signed-in account
- **GIVEN** the user has signed in to Buddy in the browser
- **WHEN** the browser requests account profile, settings, or another protected resource
- **THEN** the backend uses the current Buddy session and applies the same owner checks as in Electron

### Requirement: Microphone capture requires browser permission
Buddy SHALL request microphone access only after a user starts recording and SHALL NOT record or upload audio when browser permission is denied or unavailable.

#### Scenario: [WEB-004] User grants microphone permission
- **WHEN** the user starts recording and grants the browser's microphone prompt
- **THEN** Buddy records the utterance and enables submission to the HTTPS backend

#### Scenario: [WEB-005] User denies microphone permission
- **WHEN** the browser rejects microphone access
- **THEN** recording does not start, no voice request is sent, and Buddy explains how to allow microphone access in browser site settings and retry

#### Scenario: [WEB-006] Microphone API is unavailable
- **WHEN** the browser cannot provide secure microphone access or lacks the required recording APIs
- **THEN** Buddy does not start recording or send audio and displays a clear HTTPS/browser-support message
