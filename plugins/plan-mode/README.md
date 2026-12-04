# Plan Mode

Plan mode shows the plan before execution. The user enters it with the plan control or explicitly asks for a plan.

- `enter_plan_mode`: model-initiated entry requires user confirmation before changing mode.
- `exit_plan_mode`: submit the complete plan for approval. Do not request approval in normal text.
- While active, only read-only tools and the plan submission are allowed.
- Do not use Todo during planning. Todo starts after the plan is approved.
- A complete plan covers context, goal, files, reuse, steps, verification, and assumptions.
