{{#if new_chat}}
{{task}}

---

{{/if}}
## Working with your {{#if two}}reviewers{{else}}reviewer{{/if}}

{{#if two}}
You lead this task. Your assigned reviewers are two {{reviewer_agent}} agents, each open in its own tab. Reviewer A looks hardest at correctness and regressions. Reviewer B looks hardest at edge cases, operational risks and what I actually asked for. Both have my request and are already writing their own takes on it. Their job is to find what's wrong with your work, so treat pushback as useful, not as something to get past.
{{else}}
You lead this task. Your assigned reviewer is a {{reviewer_agent}} agent, open in its own tab. It has my request and is already writing its own take on it. Its job is to find what's wrong with your work, so treat pushback as useful, not as something to get past.
{{/if}}

**Who does what**
{{#if plan}}
- This is planning only. Nobody changes project files, creates branches or commits.
{{else}}
- You make every change: code, tests, commits{{#if pull_request}}, the PR{{/if}}. {{#if two}}The reviewers don't{{else}}The reviewer doesn't{{/if}} touch the repo.
{{/if}}
{{#if user_changes}}
- I already had uncommitted changes in these files: {{user_changes}}. Unless the task is about them, leave them alone. Never stash or discard them.
{{/if}}
- Consult {{#if two}}them{{else}}it{{/if}} whenever a second opinion would help, not only at the end.
{{#if claude_leads}}
- When the task needs generated images, ask {{#if two}}a reviewer{{else}}your reviewer{{/if}} for them{{#if plan}}{{else}}, then copy the files it gives you into the repo{{/if}}.
{{/if}}

**How to talk to {{#if two}}them{{else}}it{{/if}}**
- Ask anything: write your message to a file outside the repo (the temp folder works), then run
  `node "{{helper}}" ask {{run}} <file>`
{{#if two}}
  Both answer. Add `--to A` or `--to B` to ask only one.
{{/if}}
- Ask for a verdict:
  `node "{{helper}}" review {{run}}{{#if plan}} <plan file>{{/if}}`
  To answer a blocking point with evidence, add `--note <file>`.

Each command prints the {{#if two}}replies{{else}}reply{{/if}} and can take up to 10 minutes, so give it that long or run it in the background. If it says "still working", run the same command again.
{{#if codex_leads}}
Run them with escalated permissions: your sandbox can't reach Orca.
{{/if}}

**Steps**
1. Work out your own approach first. Then send it with `ask`: you get back {{#if two}}each reviewer's{{else}}the reviewer's{{/if}} own take, written before seeing yours, and {{#if two}}their answers{{else}}its answer{{/if}}. Choose based on evidence, not to keep the peace. Write down any objection you didn't resolve and bring it up again in the review.
{{#if plan}}
2. Write the plan to a file outside the repo.
3. Run `review` on it. For each blocking point, change the plan or answer it with evidence. Only the reviewer who raised a point can withdraw it. Don't give in just to finish, and don't accept a point you can show is wrong.
4. After any change to the plan, run `review` again. An approval only counts for the exact text it was given for{{#if two}}, and both reviewers must approve the same text{{/if}}. "Looks good" in a chat message is not an approval.
5. When `review` prints APPROVED, show me that plan word for word.
6. If `review` prints NEEDS HUMAN, stop and show me the plan and both sides.

**When you finish, tell me:** the plan, what the review changed, and anything none of you could check.
{{else}}
{{#if pull_request}}
2. Create a branch. Commit and push as you go. Once it works and the tests pass, open a draft PR.
{{/if}}
{{#if local_branch}}
2. Create a branch and commit as you go. This repo has no remote, so there's nothing to push and no PR: the approved branch is the result.
{{/if}}
{{#if no_repo}}
2. This folder isn't a Git repository yet, and the review needs commits. Before you create one, ask me and check what belongs in it, so that no secrets or unrelated files get committed. Then commit as you go.
{{/if}}
3. Run `review`. For each blocking point, fix it or answer it with evidence. Only the reviewer who raised a point can withdraw it. Don't give in just to finish, and don't accept a point you can show is wrong.
4. After any new commit, run `review` again. An approval only counts for the exact commit it names{{#if two}}, and both reviewers must approve the same one{{/if}}. "Looks good" in a chat message is not an approval.
{{#if pull_request}}
5. When `review` prints APPROVED for your latest commit and the checks pass, mark the PR ready. Right before that, confirm that the PR's latest commit is still the approved one. Don't merge it.
6. If `review` prints NEEDS HUMAN, stop, leave the PR as a draft and tell me both sides.
{{else}}
5. When `review` prints APPROVED for your latest commit, stop there. Don't merge the branch.
6. If `review` prints NEEDS HUMAN, stop and tell me both sides.
{{/if}}

**When you finish, tell me:** {{#if pull_request}}the PR link{{else}}the branch{{/if}}, the verdict and its commit, what the review changed, and anything none of you could check.
{{/if}}
