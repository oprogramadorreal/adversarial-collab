# Change this plugin

There's no build step and nothing to install. Orca runs these files as they are.

## Set it up

1. Clone this repository.
2. In Orca, open **Settings → Plugins → ⋯ → Development folders…**, add the folder, then review and enable the plugin.

From now on Orca runs your folder, and what you save is live. If you also installed the plugin from GitHub, turn off its slash command and disable it, so you don't have two.

## Make a change

| To change | Edit |
| --- | --- |
| What the agents are told, for everyone | [prompts/lead.md](prompts/lead.md) and [prompts/reviewer.md](prompts/reviewer.md) |
| What the agent that refines a prompt is told | [prompts/refiner.md](prompts/refiner.md) |
| The slash command | [prompts/command.md](prompts/command.md) |
| The panel | [src/panel.tsx](src/panel.tsx), and [src/view.mjs](src/view.mjs) for what it says about a run |
| Which agents there are, and who can review whom | [src/agents.mjs](src/agents.mjs) |
| What the agents hear about the task before theirs in the queue | [src/handover.mjs](src/handover.mjs) |
| What a task in the queue can wait for and start from | [src/follow.mjs](src/follow.mjs) |

In a prompt, `{{name}}` puts in a value, and `{{#if name}} … {{else}} … {{/if}}` keeps a part only when it applies. The names are in `src/start.mjs` (for the refiner in `src/refine.mjs`), and so is what `{{rules}}` says about who may change files, when the lead has to ask first and, when the work stays on this branch, how to commit and push. Nobody can take that out of their own text. **See and edit the prompts** in the panel shows the result.

The originals have to fit every team: any agent can lead, with one or two of the others as reviewers. `{{reviewer_a_agent}}` and `{{reviewer_b_agent}}` say who they are, and `{{lead_agent}}` who leads. `{{reviewer_agent}}` is all of them in the lead's text, and the one who reads it in the reviewers' text.

What you save in the panel is only for you. It's in `~/.adversarial-collab/prompts`, and while a prompt says **(edited)** in the panel, your tasks don't use the one in this folder.

The pictures in the README show two states from [src/panel.check.ts](src/panel.check.ts), `form with text` and `approved with a review open`. If the panel looks different afterwards, draw them again with `orca-ide plugin shot` on one of GitHub's Linux computers. Don't do it on your own: Orca sometimes captures its own window instead, with the names of your projects.

The picture that Orca shows in **Settings → Plugins** is [images/cover.png](images/cover.png), named under `cover` in `orca-plugin.json`. It's the top of the two dark pictures side by side, 1600×1000, so make it again when you draw those again.

## Test it

```
orca plugin test .
orca plugin check .
```

The first runs all the tests. They use stand-ins for Orca and GitHub and temporary Git repositories, so they open no chats and merge nothing. To run a single file that ends in `.mjs`, use `node --test test/queue.test.mjs`. The second draws every state of the panel and reports anything that Orca would refuse. On Linux the command is `orca-ide`.

## Release it

1. Raise `version` in [orca-plugin.json](orca-plugin.json), in the same pull request as the change: the last number for a fix, the middle one for something new. Do that every time people who use the plugin would notice the change. Orca then turns the plugin off for you until you review your folder again in **Settings → Plugins**. That happens after every change to this file, but only with a development folder.
2. Commit and push to `main`.

GitHub tests it on Windows, macOS and Linux. If everything passes, it publishes that commit as the new version, with your commit messages as the release notes. If something fails, push a fix. You don't have to raise the version again.

Wait until it's out before you push anything that shouldn't be in it. After that, what you push to `main` stays unpublished until you raise the version again.

An update that needs new access has to be approved again by everyone who uses the plugin. New access means a new panel, command, shortcut or capability in `orca-plugin.json`, so only add one when it's worth that.

## How it's built

| File | What it does |
| --- | --- |
| `orca-plugin.json` | Tells Orca about the panel, the shortcut and the access it needs |
| `src/panel.tsx`, `src/worker.mjs` | The panel, and its half that runs in Node. `src/protocol.ts` is what they say to each other |
| `src/fields.mjs` | Cuts a long task into several text fields, because Orca can't show it in one |
| `src/panel.check.ts` | The states of the panel that `orca plugin check .` draws |
| `collab.mjs` | The commands that the agents run: `start`, `ask`, `review`, `status` |
| `src/start.mjs`, `src/prompts.mjs` | Opens the chats and fills in the prompts, the original ones or a person's own |
| `src/refine.mjs` | Opens the chat that refines a prompt, and finds the new text in what it says, and how that wants to finish |
| `src/agents.mjs` | The agents this works with, and who can review whom. The panel and Node both use it |
| `src/models.mjs` | Who reviews, and the model, effort and Ultracode chosen for each agent |
| `src/ultracode.mjs` | Turns Ultracode on or off in a Claude Code chat, before it gets its task |
| `src/ask.mjs`, `src/review.mjs` | A message to the reviewers, and a round of verdicts |
| `src/delivery.mjs` | Sends each message once and waits for the answers. Sends nothing to a reviewer that the user stopped |
| `src/queue.mjs` | The tasks that wait: adding, changing and removing them, and starting each one when it's time. `src/worker.mjs` has it look again and again |
| `src/follow.mjs` | Which choices go together for a task in the queue. The panel and Node both use it |
| `src/finish.mjs` | Whether a task is really over, from what Git, GitHub and Orca say |
| `src/place.mjs` | Switches to where the next task starts, and deletes a merged branch. Refuses when something could get lost |
| `src/github.mjs` | What GitHub says about a pull request, and the merge |
| `src/handover.mjs` | What the agents hear about the task before theirs |
| `src/git.mjs` | Which commit is being reviewed, and whether it's complete and pushed. It also finds the repositories in a folder that has several |
| `src/orca.mjs` | Every call to Orca's command line. If an Orca update breaks something, look here first |
| `src/install.mjs` | What it keeps outside its own folder: the file that the agents run, and the slash command |
| `src/store.mjs` | One folder for each run, in `~/.adversarial-collab/runs`. A task in the queue is a run too, only without chats. It also has the locks, so that nothing starts or changes twice |
