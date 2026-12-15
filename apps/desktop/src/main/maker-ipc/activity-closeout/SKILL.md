---
name: activity-closeout
description: Coordinate closeout of the current activity and its execution sessions, then submit the verified outcome to Cindy.
---

Before changing anything, verify any condition in the user's request against the evidence. Apply the activity's own instructions and skills within the authorized scope.

1. Inspect the current inventory with `buddy_activity inspect_closeout`. Account for all bound execution sessions, including retries and abandoned attempts. Check actual resource owners for fixtures, debug processes, simulator instances, browser tabs or profiles, and background work.
2. Reuse verified closeout evidence. If evidence is missing, use continue on the original execution to handle any missing verification, delivery, or cleanup through `buddy_activity continue`. Let it follow its project or environment's instructions. If no skill applies, ask it to check the deliverables, inventory its resources, safely remove what it owns and can discard, and report what remains. After a continuation is accepted, yield and verify the incoming report. Continue one execution per turn.
3. Complete the activity's own records and cleanup. Check ownership and current use before releasing resources. Preserve outputs, shared or protected resources, uncommitted work, and anything with uncertain ownership. For unclear ownership, unmerged work, or an unresolved blocker, give the facts and ask the user only if a decision is required.
4. Submit the verified result with `buddy_activity commit_closeout`. Include evidence, anything retained and why, and the actual status of each incomplete item. Cindy checks ownership, recycles eligible registered temporary files and releases idle runtimes after the turn. Do not attempt to stop your own runtime. Session history stays available unless the user also authorized archival.
5. While waiting for a continuation, stay silent if there is no decision or useful update for the user. Once the outcome is ready, prepare one report that covers the original request and the actual closeout result.
