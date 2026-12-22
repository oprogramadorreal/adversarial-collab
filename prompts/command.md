---
name: adversarial-collab
description: Works on a task together with one or two reviewers of the other agent (Codex when Claude leads, Claude when Codex leads), each in its own Orca chat tab, until they approve the exact final commit or plan. Use only when the user asks for adversarial collaboration, or asks for the other agent to challenge or approve the work. It opens new chats that use the user's quota, so never start it on your own.
argument-hint: "[what you want done]"
---

# Adversarial collaboration

You lead the task from this chat. Your reviewers are the other agent, each in a new tab.

1. **Settle the request.** It's what the user wrote with this command, or what you were already discussing. If you'd have to guess what they want, ask them first.

2. **Write the brief** to a UTF-8 file in the temp folder. The reviewers see nothing else from this chat, so include:
   - a short title on the first line
   - the request in the user's own words
   - facts they need: decisions already made, limits, links, and the full paths of files or pasted images

   Leave out your own plan and opinions. The reviewers write their own take before they see yours.

3. **Open the reviewers:**

   ```
   node {{helper}} start --brief "<brief file>"
   ```

   - Add `--reviewers 2` if the user wants two reviewers.
   - Add `--goal current-branch` if the user wants the work on the branch they're on, without a new branch or pull request.
   - Add `--goal plan` if the user only wants a plan, with no changes to the project.
   - In Codex, run it with escalated permissions: the sandbox can't reach Orca.

4. **Follow what it prints.** Those are your instructions for the rest of the task.
