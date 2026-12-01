# subagent tool

Start a bounded side task in an isolated child session.

- `subagent` returns immediately with `id`, `sessionId`, and `status=running`.
- The parent continues its critical path.
- `subagent_status` checks progress without waiting.
- `subagent_wait` waits only when joining; a deadline returns `running`, not failure.
- Completion is appended to the parent session as a notification.
