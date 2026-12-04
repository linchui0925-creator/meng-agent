# Subagents

Run a bounded objective in an isolated child session.

- The child inherits the workspace but not the parent conversation.
- Explorer and Reviewer are read-only; Worker writes only inside `write_scope`.
- `mainLane` records the parent's non-overlapping work while the child runs.
- The parent can poll status or wait when it needs to join.
- Long-running work stays `running`; elapsed time alone is not failure.
