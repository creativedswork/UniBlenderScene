# Preserve a scene across image-history limits

Read when the next visual batch approaches the active model/provider image
limit or the host reports an image-count error. Count image blocks from all
sources, including references, renders, screenshots and Provider results;
repeated copies count again. Use the host's count when available, otherwise
keep a conservative estimate. A smaller image still counts.

Reserve room for references, five-view review and final evidence. When the
limit is unknown, checkpoint around 35 images as a conservative workflow
default, not a claimed Provider limit; respect any lower active limit.

Before exceeding the budget, write `.canova/runs/<scene-id>/handoff.md` with:

- Scene ID, current phase, status and iteration.
- Frozen plan/criterion IDs and reference labels/image paths.
- Selected conflict interpretations, user corrections and excluded features.
- Observed differences, composition approval state and next tool action.

Keep signed URLs and credentials out. Compact only if the host actually removes
old image blocks; otherwise use a fresh conversation carrying the handoff.
Read `scene_get images=none` first and reload only evidence needed for the next
step. If file writing or switching is unavailable, return the handoff text and
ask the operator to save it and open a fresh conversation.

Do not restart the scene, reset budgets, record approval or use `scene_continue`
merely to change conversations. The service cannot delete images retained by
the host; retrying the same history or resizing files does not reduce its image
count. Never skip required visual review or fabricate evidence to fit the budget.
