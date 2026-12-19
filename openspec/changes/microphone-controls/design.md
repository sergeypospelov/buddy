# Design

## Context

`desktop/app/page.tsx` currently calls `getUserMedia({ audio: true })` for each recording and stops its tracks when the turn ends. There is no device selector or signal measurement. See proposal.md and `specs/spoken-dialogue/spec.md` for the expected behavior.

## Goals / Non-Goals

**Goals:** Use one selected input for preview and the next recording, measure its captured signal, and release microphone resources when they are not in use.

**Non-Goals:** Save a preferred microphone across app restarts, expose output devices, or alter the audio sent to the server.

## Decisions

- Enumerate `audioinput` devices when the user opens microphone controls. If labels are unavailable until permission is granted, request an audio permission probe as part of that explicit action, stop the probe tracks, then enumerate again. Show a readable fallback label if the platform still hides a device name.
- Keep the selected `deviceId` in client state. Pass it as an exact `deviceId` constraint for preview and recording; do not silently fall back to another microphone if it disappears or cannot be opened. Refresh the list on `devicechange` and show an unavailable state until the user selects an available input.
- Start a preview stream only while the microphone check is open, and use the same selected input when recording. Stop all tracks and close the audio context when the preview closes, a recording ends or is cancelled, the window loses focus, or the component unmounts.
- Measure the stream with a Web Audio analyser and derive a smoothed level from its samples. The rendered meter reflects these samples; CSS may style the level but must not run an independent activity animation. An inactive or silent stream maps to zero/minimal level.
- Keep selection and meter state in the client. No server API or stored conversation data is needed, and the previous recording remains an immutable Blob when selection changes.

## Risks / Trade-offs

- Device labels may be hidden before permission → request permission only after a user opens the controls and provide a clear denied/unavailable state.
- Input devices can disappear while a stream is active → observe track ending and `devicechange`, stop the meter, notify the user, and require an explicit replacement selection.
- A preview stream left open can capture unexpectedly → scope it to the open preview or recording lifecycle and stop its tracks on every exit path.

## Migration Plan

No persisted settings or server contract changes are needed. Reverting the client controls restores the current default-device recording behavior.
