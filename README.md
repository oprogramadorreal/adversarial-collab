# Adversarial Collab

One agent leads a task. One or two reviewers, always the other agent, try to break its work. They go
back and forth in open Orca chat tabs until every reviewer approves the exact final commit.

## Use it

**From the panel.** Press Ctrl+Alt+D, or pick Adversarial Collab in the right sidebar. Write what you
want done, choose who leads, and press Ctrl+Enter. The lead opens in front and the reviewers open in
their own tabs. The panel then shows who is doing what, each review, and when one of them needs you.

**From an open chat**, which is the way to include images:

```
/adversarial-collab Add a CSV export to the reports page
```

In a Codex chat it's `$adversarial-collab`. The chat you type it in becomes the lead. You can say things
like "with two reviewers" or "just the plan".

## What happens

1. The reviewers write their own take on your request before they see the lead's plan.
2. The lead makes all the changes and asks them whatever it wants.
3. With a remote, it pushes a branch and opens a draft PR.
4. Every reviewer gives a verdict on the exact commit: approve or block, with reasons. A new commit
   needs a new verdict.
5. When all of them approve, the lead marks the PR ready. It never merges.
6. After three rounds without agreement they stop, and you get both sides.

The verdict is read from the reviewer's own chat and tied to a one-time code and the commit, so the lead
can't approve its own work by mistake. It's evidence, not a lock: these are agents with access to your
computer.

## Change it

**What the agents are told:** edit [prompts/lead.md](prompts/lead.md) and
[prompts/reviewer.md](prompts/reviewer.md). The next run uses them. `{{name}}` puts in a value, and
`{{#if name}} … {{else}} … {{/if}}` keeps a part only when it applies. The names are in `src/start.mjs`.

**The panel:** edit [src/panel.tsx](src/panel.tsx). Orca reloads it when you save.

Then run the tests. They use a stand-in for Orca and real Git repositories in a temporary folder, so they
open no chats:

```
orca plugin test .
```

`orca plugin check .` draws every state of the panel and reports anything Orca would refuse. `node --test`
runs everything except the panel's own tests, and needs no Orca.

## Install it on another computer

You need Orca, Claude Code, Codex, Git and Node 22 or newer. With GitHub's command line (`gh`) too, the
panel links to the pull request, and the reviewers see the same changes it does even when it isn't based
on the main branch. Clone this repository, then in its folder:

1. `node collab.mjs setup` links the slash command to this folder for both agents, so later changes here
   apply at once.
2. In Orca, open Settings → Plugins → Development folders and add this folder. Then review what the
   plugin can access and enable it.

To remove it, take the folder out of that list and run `node collab.mjs setup --remove`.

## How it's built

| File | What it does |
| --- | --- |
| `orca-plugin.json` | Tells Orca about the panel, the shortcut and the access it needs |
| `src/panel.tsx`, `src/worker.mjs` | The panel, and its half that runs in Node. `src/protocol.ts` is what they say to each other |
| `src/view.mjs` | The words the panel uses for a run |
| `SKILL.md` | The slash command, for both agents |
| `collab.mjs` | The commands the agents run: `start`, `ask`, `review`, `status` |
| `src/start.mjs`, `src/prompts.mjs` | Opens the chats and fills in the prompts |
| `src/ask.mjs`, `src/review.mjs` | A message to the reviewers, and a round of verdicts |
| `src/delivery.mjs` | Sends messages once and waits for the answers |
| `src/git.mjs` | Which commit is being reviewed, and whether it's complete and pushed |
| `src/orca.mjs` | Every call to Orca's command line. If an Orca update breaks something, look here first |
| `src/store.mjs` | One folder per run in `~/.adversarial-collab/runs`. You can delete old ones |
