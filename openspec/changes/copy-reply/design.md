# Design

## Summary

The conversation message component exposes a copy button for both roles. Each button calls a shared clipboard helper with only `message.text`; it never includes the label or adjacent messages.

## Clipboard behavior

- Prefer `navigator.clipboard.writeText`.
- If the Clipboard API is unavailable, use a temporary textarea and `document.execCommand("copy")`.
- Remove the temporary element after the attempt.
- Show success or failure in the existing notice line.
