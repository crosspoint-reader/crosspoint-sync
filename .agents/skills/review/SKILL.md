---
name: review
description: Review a crosspoint-sync PR, a branch or review comments. Also use before opening a PR.
---

Read only, unless the human asks you to fix or post.

1. Read the goal and the diff. Before using any list, play through how people
   would really use this over a few days, and what could go wrong.
2. Look for a smaller way to reach the same goal.
3. Only then check for gaps: order of events, lost connection, data lost or sent
   twice, another user's data, accessibility.
4. Reproduce the most likely problems, also on `main`. Say what you only read.
5. Report the verdict first, then must fix, should fix and leave it.

One round only. After a fix, rerun the tests and the same cases.

Before your own PR that changes syncing, stored data, sign-in or deleting, ask
two fresh agents once: one tries to break it, one looks for a smaller solution.
Give them the goal and the diff, not your conclusions. They only read and start
no other agents.
