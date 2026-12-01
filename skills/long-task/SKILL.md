---
name: long-task
description: Plan, track, and verify multi-step tasks and long-running work.
allowed-tools:
  - skill
  - read
  - read_many
  - grep
  - glob
  - edit
  - write
  - bash
  - todo_write
  - enter_plan_mode
  - exit_plan_mode
  - get_goal
  - create_goal
  - update_goal
  - subagent
  - subagent_status
  - subagent_wait
  - ralph
  - ask_user_question
---
# Long Task

## Use when
- The task has 3 or more distinct steps.
- The task is non-trivial or needs multiple operations.
- The user provides multiple tasks or asks for a task list.
- Work continues across turns or needs a Goal.

## Do not use
- The task is single-step, trivial, or can be completed in under 3 steps.
- The request is purely conversational or informational.

## Workflow
1. Read the relevant skill first when one matches.
2. Explore with `read`, `grep`, and `glob`. Stay inside the relevant paths.
3. If a plan is requested, use Plan mode and explore before submitting.
4. If a written plan helps, `todo_write` can record `plan.objective`, `plan.scope`, `plan.acceptance`, and optional per-step acceptance.
5. Prefer one Todo `in_progress`; use multiple only when the work is genuinely parallel.
6. When a step is complete, record `evidence` if it is available. Test/build output, a record id, or user-visible proof all count.
7. When the task spans turns, create or update a Goal if it helps preserve direction.
8. For independent side work, start a subagent and keep the main task moving. Poll with `subagent_status`; use `subagent_wait` when joining. A long-running child is not a failure.

## Asking the user
- Never ask for facts you can find by reading the workspace.
- Ask only about user-owned requirements, preferences, tradeoffs, permissions, or material ambiguity.
- Batch related questions in one `ask_user_question` call.
- Do not use `exit_plan_mode` to ask ordinary clarifying questions.

## Verification
- Run the relevant test, typecheck, build, or user-visible check.
- If evidence is missing, say what remains unverified.
- Report changed files, checks run, and any remaining limitation.
