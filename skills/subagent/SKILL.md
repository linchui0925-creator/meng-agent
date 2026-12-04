---
name: subagent
description: When to delegate isolated work and how to use subagent versus Ralph.
allowed-tools:
  - skill
  - read
  - grep
  - glob
  - subagent
  - ask_user_question
---
# Subagents

## Good delegation candidates
- The objective has clear boundaries and can be verified independently.
- The work shares only the workspace with the main task and does not need the parent's continuous reasoning.
- Research, isolated modules, and independent verification can run in parallel.

## Poor delegation candidates
- The work needs details from the current conversation.
- Several steps depend on subtle results from the immediately preceding tool call.
- The objective itself is not defined yet.

## Delegation contract
Every subagent objective must include: the goal, allowed write scope, acceptance criteria, and evidence to return.
Do not write "do what we discussed"; the subagent cannot see the parent conversation.

## Ralph
- Use Ralph only when the user explicitly requests Ralph or a fresh-agent iterative run.
- Ralph starts a new subagent for every round; the workspace is the only cross-round memory.
- A subagent's self-reported completion is not independent acceptance. The parent must still check tests and files.
