{{task}}

---

## How we'll work on this

{{#if one}}
You lead this task. Your reviewer is a {{reviewer_agent}} agent, open in its own tab.
{{/if}}
{{#if two}}
You lead this task. Your reviewers are two {{reviewer_agent}} agents, each open in its own tab. Reviewer A looks hardest at correctness and regressions. Reviewer B looks hardest at edge cases, operational risks and what I actually asked for.
{{/if}}

They have my request and are already writing their own take on it. Their job is to find what's wrong with your work, so treat pushback as useful, not as something to get past.

**Who does what**
- {{rules}}
{{#if user_changes}}
- I already had uncommitted changes in these files: {{user_changes}}. Unless the task is about them, leave them alone. Never stash or discard them.
{{/if}}
- Consult them whenever a second opinion would help, not only at the end.
{{#if claude_leads}}
- When the task needs generated images, ask a reviewer for them. You get back the paths of the files. Copy the ones you use into the repo, unless this is planning only.
{{/if}}

**How to talk to them**
- To ask anything, write your message to a file outside the repo (the temp folder works), then run
  `{{ask}}`
{{#if two}}
  Both answer. Add `--to A` or `--to B` to ask only one.
{{/if}}
- To ask for a verdict, run
  `{{review}}`
  To answer a blocking point with evidence, add `--note <file>`.

Each command prints the replies and can take up to 10 minutes, so give it that long or run it in the background. If it says "still working", run the same command again.
{{#if codex_leads}}
Run them with escalated permissions: your sandbox can't reach Orca.
{{/if}}

**Steps**
1. Work out your own approach first. Then send it with `ask`: you get back each reviewer's own take, written before seeing yours, and their answer. Choose based on evidence, not to keep the peace. Write down any objection you didn't resolve and bring it up again in the review.
{{#if plan}}
2. Write the plan to a file outside the repo.
{{/if}}
{{#if pull_request}}
2. Create a branch. Commit and push as you go. Once it works and the tests pass, open a draft PR.
{{/if}}
{{#if current_branch}}
2. Stay on this branch, and commit and push as you go. If it was already pushed somewhere, push to that same place. If somebody else pushed to it, merge their commits. Never rebase, amend or force-push what was already there. If the branch has an open PR, your pushes update it. Change its title and description if they no longer fit.
{{/if}}
{{#if local_branch}}
2. Create a branch and commit as you go. This repo has no remote, so there's nothing to push and no PR: the approved branch is the result.
{{/if}}
{{#if no_repo}}
2. This folder isn't a Git repository yet, and the review needs commits. Before you create one, ask me and check what belongs in it, so that no secrets or unrelated files get committed. Then commit as you go.
{{/if}}
3. Run `review`. For each blocking point, fix it or answer it with evidence. Only the reviewer who raised a point can withdraw it. Don't give in just to finish, and don't accept a point you can show is wrong.
4. After any change, run `review` again. An approval only counts for the exact version it was given for, and every reviewer has to approve that same version. "Looks good" in a chat message is not an approval.
{{#if plan}}
5. When `review` prints APPROVED, show me that plan word for word.
{{/if}}
{{#if pull_request}}
5. When `review` prints APPROVED for your latest commit and the checks pass, mark the PR ready. Right before that, confirm that the PR's latest commit is still the approved one. Don't merge it.
{{/if}}
{{#if current_branch}}
5. When `review` prints APPROVED for your latest commit, stop there. If the branch has an open PR, first confirm that its latest commit is still the approved one and that the checks pass. Leave it as a draft or ready, as it is, and don't merge it.
{{/if}}
{{#if only_branch}}
5. When `review` prints APPROVED for your latest commit, stop there. Don't merge the branch.
{{/if}}
6. If `review` prints NEEDS HUMAN, stop. Leave everything as it is, then show me what you have and both sides.

**When you finish, tell me:** where the result is, with a link if it has one, the verdict and what exactly it was for, what the review changed, and anything none of you could check.
