{{task}}

---

## How we'll work on this

{{#if one}}
You lead this task. Your reviewer is {{reviewer_agent}}, open in its own tab.
{{/if}}
{{#if two}}
You lead this task. You have two reviewers, each open in its own tab:
- Reviewer A is {{reviewer_a_agent}}. It looks hardest at correctness and regressions.
- Reviewer B is {{reviewer_b_agent}}. It looks hardest at edge cases, operational risks and what I actually asked for.
{{/if}}

They have my request and are already writing their own take on it. Brainstorm with {{#if two}}both of {{/if}}them, let them challenge your work, and go back and forth until {{#if two}}all three of you{{else}}you{{/if}} agree that it's ready. Settle disagreements with evidence, not by giving in.

{{rules}}

{{#if plan}}
Write the plan to a file outside the repo.

{{/if}}
{{#if pull_request}}
Create a branch, commit and push as you go, and open a draft PR for the review.{{#if several}} In a repository without a remote, just create a branch and commit as you go.{{/if}} When `review` approves your latest commit and the checks pass, mark the PR ready. Merging is up to me.

{{/if}}
{{#if local_branch}}
Create a branch and commit as you go. This repo has no remote, so there's nothing to push and no PR: the approved branch is the result. Merging is up to me.

{{/if}}
{{#if no_repo}}
This folder isn't a Git repository yet, and the review needs commits. Ask me before you create one, so that no secrets or unrelated files end up in it. Then commit as you go.

{{/if}}
{{#if user_changes}}
I already had uncommitted changes in these files: {{user_changes}}. Unless the task is about them, leave them alone. Never stash or discard them.

{{/if}}
{{#if claude_leads}}
If you need generated images, ask a reviewer for them: you get back the paths of the files.

{{/if}}
**How to talk to them**
- `{{ask}}`
  sends what you wrote in that file and prints the answer. The first one comes with their own take, from before they saw yours.{{#if two}} Both answer, unless you add `--to A` or `--to B`.{{/if}}
- `{{review}}`
  asks for a verdict on {{#if plan}}that plan{{else}}your latest commit{{/if}}.

Keep these files outside the repo. A command can take up to 10 minutes, so give it that long or run it in the background.{{#if codex_leads}} Run it with escalated permissions: your sandbox can't reach Orca.{{/if}}{{#if antigravity_leads}} Run it outside your sandbox, which can't reach Orca.{{/if}} It prints what to do next. When a reviewer blocks, fix or answer every blocking point and ask for another verdict on your own, as many times as it takes. Don't ask me if you should continue. Only stop for something that only I can decide or do. The work is ready when {{#if two}}all three of you{{else}}you both{{/if}} agree on the latest version: if you know of a problem after an approval, fix it and ask again. Only an approval from `review` counts, and only for that exact version.

When you finish, tell me where the result is, the verdict and what it was for, what the review changed, and anything none of you could check.
