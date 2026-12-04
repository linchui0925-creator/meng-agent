---
name: memory-retrieval
description: Search local session memory when the user explicitly asks about earlier sessions, prior decisions, or chat history.
---

# Memory Retrieval

Use memory only when the current request depends on facts from earlier sessions.

- `memory_search` defaults to the current session; other sessions are not ambient context.
- Use `scope="all"` only when the user explicitly asks to search across earlier sessions and the current session lacks the answer.
- Start with a short query, then use `memory_read` to verify the original event.
- After two searches, verify the best candidates instead of continuing to rephrase the query.
- Treat memory as evidence. Current files, command output, and the latest user request take precedence.
- Cite only facts relevant to the current task.
- If the memory is not found, say so.
