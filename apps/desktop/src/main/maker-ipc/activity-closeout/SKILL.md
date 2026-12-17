---
name: activity-closeout
description: Unified closeout skill for Cindy Bot dispatched execution sessions and Agent Bot activities, used for requested closeout and the 24-hour idle goal review.
---

Core closeout rules:
- Before changing anything, verify any condition in the user's request against actual evidence. Apply the owning workspace's instructions and skills within the authorized scope.
- Verify completion against the conversation and actual evidence; do not assume the goal is complete just because work stopped.
- Preserve deliverables, shared or protected resources, and uncommitted or unmerged work. Check ownership and current use before releasing resources; keep anything with unclear ownership.
- Clean only non-deliverable intermediate artifacts, temporary files, debug processes, and other resources you own that are safe to discard.
- Report the verified outcome, what was cleaned or released, and anything retained with reasons.

## Agent Bot activity closeout

When acting as an Agent Bot activity for requested closeout or a 24-hour idle goal review:
1. Inspect the current inventory with `buddy_activity inspect_closeout`. Account for all bound execution sessions, including retries and abandoned attempts. Check actual resource owners for fixtures, debug processes, simulator instances, browser tabs or profiles, and background work.
2. Reuse verified closeout evidence. If evidence is missing, use continue on the original execution to handle any missing verification, delivery, or cleanup through `buddy_activity continue`. Let it follow its project or environment's instructions. If no skill applies, ask it to check the deliverables, inventory its resources, safely remove what it owns and can discard, and report what remains. After a continuation is accepted, yield and verify the incoming report. Continue one execution per turn.
3. Complete the activity's own records and cleanup. Check ownership and current use before releasing resources. Preserve outputs, shared or protected resources, uncommitted work, and anything with uncertain ownership. For unclear ownership, unmerged work, or an unresolved blocker, give the facts and ask the user only if a decision is required.
4. Submit the verified result with `buddy_activity commit_closeout`. Include evidence, anything retained and why, and the actual status of each incomplete item. Cindy checks ownership, recycles eligible registered temporary files and releases idle runtimes after the turn. Do not attempt to stop your own runtime. Session history stays available unless the user also authorized archival.
5. Idle goal review: when the turn asks you to review an activity after 24 hours of inactivity, verify the original user goal and intent against the evidence instead of assuming completion. Use `goal_status=completed` only when the goal is verified complete so Cindy can clean up and archive the activity; otherwise use `goal_status=incomplete` and report the remaining work so Cindy keeps the activity open for follow-up.
6. While waiting for a continuation, stay silent if there is no decision or useful update for the user. Once the outcome is ready, prepare one report that covers the original request and the actual closeout result.

## Execution session idle review

When this execution session itself receives the 24-hour idle closeout review:
1. First use this conversation and actual evidence to verify whether the original user goal and intent are really complete.
2. If the goal is not complete, cannot be verified from evidence, or still needs follow-up, preserve the session and every resource needed to continue follow-up: do not clean up deliverables, work in progress, or remaining task resources, and call `session_closeout` with `goal_status=incomplete`, a concise summary, and a `retained_note`.
3. Only after the goal is verified complete, clean non-deliverable intermediate artifacts, temporary files, debug processes, and other resources you own that are safe to discard, while preserving deliverables, shared or protected resources, and uncommitted or unmerged work.
4. Call `session_closeout` exactly once with `goal_status=completed` after that cleanup, or `goal_status=incomplete` with the retained boundary; include a concise summary and any retained note.
5. Do not archive or delete the session yourself; Cindy archives it only after a completed decision when it is safe.
