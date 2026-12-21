---
name: activity-closeout
description: Unified closeout skill for Cindy Bot dispatched execution sessions, used for the 24-hour idle goal review.
---

Core closeout rules:
- Before changing anything, verify any condition in the user's request against actual evidence. Apply the owning workspace's instructions and skills within the authorized scope.
- Verify completion against the conversation and actual evidence; do not assume the goal is complete just because work stopped.
- Preserve deliverables, shared or protected resources, and uncommitted or unmerged work. Check ownership and current use before releasing resources; keep anything with unclear ownership.
- Clean only non-deliverable intermediate artifacts, temporary files, debug processes, and other resources you own that are safe to discard.
- Report the verified outcome, what was cleaned or released, and anything retained with reasons.

## Execution session idle review

When this execution session itself receives the 24-hour idle closeout review:
1. First use this conversation and actual evidence to verify whether the original user goal and intent are really complete.
2. If the goal is not complete, cannot be verified from evidence, or still needs follow-up, preserve the session and every resource needed to continue follow-up: do not clean up deliverables, work in progress, or remaining task resources, and call `session_closeout` with `goal_status=incomplete`, a concise summary, and a `retained_note`.
3. Only after the goal is verified complete, clean non-deliverable intermediate artifacts, temporary files, debug processes, and other resources you own that are safe to discard, while preserving deliverables, shared or protected resources, and uncommitted or unmerged work.
4. Call `session_closeout` exactly once with `goal_status=completed` after that cleanup, or `goal_status=incomplete` with the retained boundary; include a concise summary and any retained note.
5. Do not archive or delete the session yourself; Cindy archives it only after a completed decision when it is safe.
