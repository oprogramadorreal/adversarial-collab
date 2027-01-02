<img src="images/icon.png" width="80" alt="">

# Adversarial Collab

A plugin for [Orca](https://orca.dev) that makes Claude Code, Codex and Antigravity check each other's work.

You write a task. One agent leads and does the work, and one or two others look for what's wrong with it. They go back and forth in open chat tabs until every reviewer approves the exact final commit. You can watch all of it and step in at any time.

<table>
  <tr>
    <th>You write the task</th>
    <th>The agents work until they agree</th>
  </tr>
  <tr>
    <td valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="images/form-dark.png">
        <img src="images/form-light.png" width="360" alt="The form in Orca's sidebar: what you want done, a button to refine it, what to finish with, who leads and who the two reviewers are, the model and effort of each agent, and a switch for Ultracode.">
      </picture>
    </td>
    <td valign="top">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="images/approved-dark.png">
        <img src="images/approved-light.png" width="360" alt="A finished task: approved by both reviewers in the second round, with a button that opens the pull request. The first round is open and shows why one of them blocked it.">
      </picture>
    </td>
  </tr>
</table>

## Install

You need Orca 1.4.316 or newer, at least two of Claude Code, Codex and Antigravity (signed in), Git, and [Node.js](https://nodejs.org) 22 or newer. For pull requests on GitHub, also the [GitHub CLI](https://cli.github.com), signed in. Your project has to be on the same computer, not on a server or in WSL.

1. In Orca, open **Settings → Plugins** and choose **Add plugin → From a Git URL…**
2. Paste `https://github.com/oprogramadorreal/adversarial-collab`, then press **Continue** and **Install**.
3. Look at what the plugin can access and press **Enable plugin**.

## Use

1. Open your project in Orca and press **Ctrl+Alt+J**, or **Cmd+Option+J** on a Mac. It's also in the right sidebar.
2. Write what you want done, as you would to a single agent. If you like, [let an agent refine it](#refine-the-prompt) first.
3. Choose what to finish with: a pull request, commits on the branch you're on, or only a plan.
4. Choose who leads, and one or two reviewers. A reviewer can be any agent except the one that leads, and two reviewers can be the same agent or different ones.
5. Choose a model and an effort for each agent, or leave them as they are to use your defaults. For Claude Code you can also turn on [Ultracode](#ultracode).
6. Press **Start**.

You can choose the agents that Orca finds on your computer and that are turned on in **Settings → Agents**. If you only have two of them, the one that doesn't lead reviews. If you make a reviewer the lead, the two trade places.

Every agent opens in its own chat tab: the lead in front, the reviewers behind it. You can watch them talk to each other, and write to them like in any other chat. The panel shows what each of them is doing. When an agent needs you, that comes first. When the task is over, open a round under **Reviews** to read what each reviewer wrote.

The first time in a project, the agents may ask if they can run `collab.mjs`. That's how they talk to each other, so you can always allow that command.

### Queue the next tasks

While a task runs, press **Queue a new task**, next to **New task**. It's the same form, but nothing starts yet: the task waits for the one before it. You can queue as many as you like. They start on their own, in that order, and never two at once. For each one you also choose:

- **Start it:** when the task before is finished, or only when its pull request is merged too.
- **Start from:** the latest default branch, or the branch of the task before.

| Finish with | From the default branch | From the branch of the task before |
| --- | --- | --- |
| **A pull request** | A new branch and a pull request, as always | A new branch on top of that one, and a pull request into it. That way several pull requests can build on each other, and nothing is merged |
| **Commits on this branch** | Commits on the default branch itself | More commits on that same branch, and in its pull request if it has one |
| **A plan only** | A plan about the project without that work | A plan about the project with that work |

A task counts as **finished** when every reviewer has approved its last commit, that commit is still the last one, the checks have passed, its agents are done, and its pull request is marked as ready. For a plan, the approval is enough. If anything is missing, or nobody can tell, the next task waits, and the panel says why.

**Merging is still up to you.** If the next task waits for the merge, anybody can do it, also on GitHub. Or turn on **Merge it for me**. Then the plugin asks GitHub to merge exactly the commit that was approved, the way your repository usually does it, and never against its rules. It has to be the pull request that was there when the task was approved. If there's one for the same commit in another project too, you merge the right one yourself. **Delete its branch after that** is a switch of its own, and only works for a branch that the task before made for itself. Both are off until you turn them on. If you change the task before after that, or start it again, or it gets another pull request, the panel asks you to choose again.

With more than one task, the panel lists them all under **Tasks**. Press one to see how it's going, or what it waits for. Until a task starts, you can edit it or remove it. What you choose for one, also its models and the prompts you edit, is only for that one. And the chat tabs of every task stay open, so you can go back to any of them.

The tasks work one after the other in the folder that's open, so the plugin switches branches there. It never does that while there are uncommitted changes that are new since the task before started. Orca has to be running. After you restart it, open the panel once, and the queue goes on.

### Stop a reviewer

If you stop a reviewer in its chat tab while it works on something from the lead, it stays stopped. The lead can't send it anything or ask for another review until you press **Let it go on** in the panel. The same goes for when you clear its chat or remove a message that's waiting there. No approval counts in the meantime. If you've started another task since, you find the button under **Paused tasks**.

### Refine the prompt

Press **Refine prompt** below your text. An agent looks at your project and at the official prompting guide for the model that leads, and rewrites your text for it. It's told to keep everything you asked for and not to change any files. It works in a chat tab of its own, and no task starts yet.

It only takes out the usual steps, like "commit and push as you go", because the agents get the ones that fit what you choose under **Finish with**. So it doesn't matter if you choose that before or after. What goes beyond the usual stays, like "don't push" or the name of a branch.

If your text asks for a plan only, or for commits on this branch, and something else is selected under **Finish with**, the panel asks you which one you want before anything starts. If you start without refining, nobody has read your text yet, so the lead is told to ask you before it changes anything.

The new text then takes the place of yours, so read it before you start. If it's long, it's in several fields, and the agents get them as one text. **Undo** brings yours back. With the gear next to the button you choose which agent does this, with which model and effort.

### Ultracode

With Ultracode, Claude Code can split its work between many agents of its own. Each Claude Code agent has a switch for it, so you can turn it on for the lead or for a single reviewer. It works with every effort and doesn't change the one you chose. When the switch is off, that agent works without it, also if your Claude Code settings turn it on for every chat. (That needs Claude Code 2.1.284 or newer. With an older one, the panel tells you that it may be on.)

Some models don't have it. Then the switch is off and says why, and it comes back on when you choose a model that has it. Claude Code also needs its dynamic workflows, which you can turn on with `/config` in a chat. If Ultracode can't be turned on when a task starts, the task stops there and tells you. The switch is only for how an agent starts: in its chat you can still change it.

### Start from a chat

This is the way to include images. First turn on **Slash command** in the panel. It's below the form, under **Start from a chat instead**. (If the panel shows a task, press **New task** to get the form back.) Then open a new chat and type:

```
/adversarial-collab Make the settings page look like this screenshot
```

In Codex it's `$adversarial-collab`. The chat you type it in leads, with the model it already has, and with Ultracode only if it's on there. The reviewers are the ones you chose in the panel, with their models. You can add things like "with two reviewers", "with Codex as the reviewer", "on this branch" or "just the plan".

### Change what the agents are told

Open **See and edit the prompts** below the form. There's one text for the lead and one for the reviewers, and you see what each agent gets with what you chose in the form. Press **Edit**, change what you like, and press **Save**. Every new task uses your text, also one that you start from a chat.

Words like `{{task}}` are filled in when a task starts. If you take out one that the agents can't do without, the panel tells you. An update of the plugin leaves your text alone, and **Original text** brings back the one that comes with the plugin.

The original texts always fit who leads, who reviews and how many they are. Yours may not. So if you've changed a text and then choose other agents or another number of reviewers, the panel asks what you want: use the original, keep your text, or cancel and leave everything as it was.

## What happens

1. Each reviewer writes its own take on the task before it sees the lead's plan.
2. The lead makes all the changes on a new branch and opens a draft pull request.
3. Each reviewer approves or blocks the exact commit, and says why. A new commit needs a new review.
4. When all of them approve, the lead marks the pull request as ready. **It never merges. That's up to you**, also when you [queue the next tasks](#queue-the-next-tasks).
5. If a reviewer blocks, the lead fixes it or answers with evidence, and asks again, until all of them approve. They only stop for something that you have to decide or do.

To go on with a branch you already have, choose **Commits on this branch**. The lead then commits and pushes there as it works, also when it's your main branch, together with any commits you hadn't pushed yet. The commits go to the branch with the same name on the remote. The reviewers look at what's new since the task started. If the branch has an open pull request, it's updated and stays a draft or ready, as it was. If it has none, you don't get one.

If your project has no remote, you get a local branch. If it's a folder with several repositories inside, you get a branch and a pull request in each one that had to change, and one approval for all of them together. If you only want a plan, nothing in your project changes.

## Good to know

- **It uses more of your limits.** Every reviewer is a full agent that reads the code and runs checks. A smaller model or a lower effort uses less, and Ultracode uses a lot more. There's no limit on how often they go back and forth, so tell the lead to stop when it's enough.
- **An approval isn't a guarantee.** It means the reviewers tried to break the work and couldn't. Take a look before you merge.
- **Why it runs with your account's access:** it opens chats through Orca's command line and looks at your Git repository. For a queue it also switches branches there, and asks GitHub about the pull requests.
- **What the queue needs, and what it can't do:** for pull requests, GitHub's own command line, `gh`, has to be installed and signed in. If you work in a fork, the original project has to be one of your remotes too. In a folder with several repositories, you merge them and delete their branches yourself. If GitHub is set to delete branches after a merge, it does that whatever you choose here.
- **Where your data goes:** the agents you choose get your task and work on your code, as in any other chat. What the plugin saves stays on your computer, in the `.adversarial-collab` folder in your home folder. There's no tracking.

## Update

Install it again the same way, or run this in a terminal. On Linux, the command is `orca-ide`.

```
orca plugin update oprogramadorreal.adversarial-collab
```

## Remove

If you turned on the slash command, turn it off in the panel first. Then remove the plugin in **Settings → Plugins**.

Your tasks, with their reviews and plans, and your own prompts stay in the `.adversarial-collab` folder in your home folder. Delete it if you don't need them any more.

## Questions and changes

Something doesn't work, or you miss something? [Open an issue](https://github.com/oprogramadorreal/adversarial-collab/issues).

You can also change the plugin itself. [CONTRIBUTING.md](CONTRIBUTING.md) shows how.

[MIT license](LICENSE)
