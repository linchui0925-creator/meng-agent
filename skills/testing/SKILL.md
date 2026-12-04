---
name: testing
description: Focused testing, type checking, and browser acceptance for the Dream project.
allowed-tools:
  - skill
  - read
  - grep
  - glob
  - bash
  - ask_user_question
---
# Testing and Acceptance

- TypeScript changes: run the relevant `tsc` check or build first, then the matching tests.
- Frontend interaction changes: exercise the user path in a real browser, not unit tests alone.
- Reuse an existing service on the required port; do not start a second instance.
- Run only checks relevant to the change. Inspect the first real error before rerunning the full suite.
- Reports must distinguish: 🟢 verified, 🟡 partially verified, 🔴 not verified.
- When a tool result is long, read it in ranges with `read` offset/limit. Do not assume the model saw the complete output.
