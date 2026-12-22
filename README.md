# Adversarial Collab

One agent leads a task. One or two reviewers, always the other agent, try to break its work. They go
back and forth in open Orca chat tabs until every reviewer approves the exact final commit.

## Use it

From any Claude Code chat in Orca:

```
/adversarial-collab Add a CSV export to the reports page
```

In a Codex chat it's `$adversarial-collab`. The chat you type it in becomes the lead. You can paste
images, and say things like "with two reviewers" or "just the plan".

## What happens

1. The reviewers open in their own tabs and write their own take on your request, before they see the
   lead's plan.
2. The lead makes all the changes and asks them whatever it wants.
3. With a remote, it pushes a branch and opens a draft PR.
4. Every reviewer gives a verdict on the exact commit: approve or block, with reasons. A new commit
   needs a new verdict.
5. When all of them approve, the lead marks the PR ready. It never merges.
6. After three rounds without agreement they stop, and you get both sides.

The verdict is read from the reviewer's own chat and tied to a one-time code and the commit, so the lead
can't approve its own work by mistake. It's evidence, not a lock: these are agents with access to your
computer.

## Change what the agents are told

Edit [prompts/lead.md](prompts/lead.md) and [prompts/reviewer.md](prompts/reviewer.md). The next run uses
them. `{{name}}` puts in a value, and `{{#if name}} … {{else}} … {{/if}}` keeps a part only when it
applies. The names are in `src/start.mjs`. Then run the tests: they check that every combination still
reads well.

## Install it on another computer

You need Orca, Claude Code, Codex, Git and Node 22 or newer. Clone this repository, then:

```
node collab.mjs setup
```

That links the slash command to this folder for both agents, so later changes here apply at once.
`node collab.mjs setup --remove` takes the links away.

## How it's built

| File | What it does |
| --- | --- |
| `SKILL.md` | The slash command, for both agents |
| `collab.mjs` | The commands the agents run: `start`, `ask`, `review`, `status` |
| `src/start.mjs` | Opens the chats and fills in the prompts |
| `src/ask.mjs`, `src/review.mjs` | A message to the reviewers, and a round of verdicts |
| `src/delivery.mjs` | Sends messages once and waits for the answers |
| `src/git.mjs` | Which commit is being reviewed, and whether it's complete and pushed |
| `src/orca.mjs` | Every call to Orca. If an Orca update breaks something, look here first |
| `src/store.mjs` | One folder per run in `~/.adversarial-collab/runs`. You can delete old ones |

Run the tests with `node --test`. They use a stand-in for Orca and real Git repositories in a temporary
folder, so they open no chats.
