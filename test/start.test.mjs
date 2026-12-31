import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { join } from 'node:path'
import { fakeOrca, folderWith, git, newFolder, newProject, TEAMS, withAntigravity, write } from './helpers.mjs'
import { seePrompts, startRun } from '../src/start.mjs'
import { listRuns, loadRun } from '../src/store.mjs'

const request = (more) => ({ task: 'Add a CSV export', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), ...more })

describe('starting a run', { concurrency: 4 }, () => {
  test('without Antigravity, the reviewer is the other agent, opens first, and only the lead takes the focus', async () => {
    for (const [lead, reviewer] of [['claude', 'codex'], ['codex', 'claude']]) {
      const orca = fakeOrca()
      const created = []
      const { id } = await startRun(request({ lead }), { orca, onCreated: (run) => created.push([run.id, run.status, orca.launched.length]) })
      assert.deepEqual(created, [[id, 'starting', 0]])
      assert.deepEqual(orca.launched.map(({ agent, focus }) => [agent, focus]), [[reviewer, false], [lead, true]])
      assert.deepEqual([...orca.chats.values()].map((chat) => chat.name), ['Reviewer: Add a CSV export', 'Lead: Add a CSV export'])
      const run = loadRun(id)
      assert.equal(run.status, 'running')
      assert.equal(run.lead.sessionId, orca.launched[1].id)
      assert.equal(run.reviewers[0].sessionId, orca.launched[0].id)
    }
  })

  test('a chat is remembered as soon as it opens, before anything else can go wrong', async () => {
    const orca = fakeOrca()
    let run
    const known = []
    orca.rename = async (chat) => {
      const { status, lead, reviewers } = loadRun(run.id)
      known.push([chat, [...reviewers, lead].some(({ sessionId }) => sessionId === chat), status])
      throw new Error("can't rename")
    }
    await startRun(request(), { orca, onCreated: (created) => (run = created) })
    assert.deepEqual(known, [['codex-1', true, 'starting'], ['claude-2', true, 'starting']])
    assert.equal(loadRun(run.id).status, 'running')
  })

  test('two reviewers are two chats of the other agent', async () => {
    const orca = fakeOrca()
    const { id } = await startRun(request({ reviewers: 2 }), { orca })
    assert.deepEqual(orca.launched.map((chat) => chat.agent), ['codex', 'codex', 'claude'])
    assert.deepEqual([...orca.chats.values()].map((chat) => chat.name.split(':')[0]), ['Reviewer A', 'Reviewer B', 'Lead'])
    assert.deepEqual(loadRun(id).reviewers.map(({ letter, sessionId }) => [letter, sessionId]), [['A', 'codex-1'], ['B', 'codex-2']])
  })

  test('any agent can lead, with any of the others as each reviewer, always in chats of their own', async () => {
    assert.equal(TEAMS.length, 18)
    for (const [lead, reviewers] of TEAMS) {
      const name = `${lead} ${reviewers}`
      const orca = withAntigravity()
      const { id } = await startRun(request({ lead, reviewers }), { orca })
      assert.deepEqual(orca.launched.map(({ agent, focus }) => [agent, focus]), [...reviewers.map((agent) => [agent, false]), [lead, true]], name)
      const run = loadRun(id)
      assert.equal(run.lead.agent, lead, name)
      assert.deepEqual(run.reviewers.map(({ letter, name, agent, sessionId }) => [letter, name, agent, sessionId]), reviewers.map((agent, index) =>
        ['AB'[index], reviewers.length === 1 ? 'Reviewer' : `Reviewer ${'AB'[index]}`, agent, orca.launched[index].id]), name)
      assert.equal(new Set([run.lead, ...run.reviewers].map(({ sessionId }) => sessionId)).size, reviewers.length + 1, name)
    }
  })

  test('the agent that leads never reviews, whoever asks for it and with any model', async () => {
    const orca = withAntigravity()
    orca.installedAgents = async () => ['claude', 'codex', 'antigravity']
    const workspace = newFolder()
    for (const [lead, name] of [['claude', 'Claude Code'], ['codex', 'Codex'], ['antigravity', 'Antigravity']]) {
      const other = lead === 'claude' ? 'codex' : 'claude'
      for (const reviewers of [[lead], [lead, other], [other, lead], [lead, lead]]) {
        for (const leadChat of [null, 'my-chat']) {
          await assert.rejects(startRun(request({ lead, reviewers, leadChat, workspace }), { orca }), {
            message: `${name} leads this task, so it can't review it too. Choose another agent as the reviewer.`
          })
        }
        await assert.rejects(seePrompts(request({ lead, reviewers })), /can't review it too/)
      }
    }
    assert.equal(orca.launched.length, 0)
    assert.equal(listRuns().some((run) => run.workspace === workspace), false)
  })

  test('if a reviewer cannot open, the lead never starts', async () => {
    const orca = fakeOrca()
    orca.failToLaunch = 2
    const workspace = newFolder()
    await assert.rejects(startRun(request({ reviewers: 2, workspace }), { orca }), /codex can't open/)
    assert.deepEqual(orca.launched.map((chat) => chat.agent), ['codex'])
    const run = listRuns().find((item) => item.workspace === workspace)
    assert.equal(run.status, 'failed')
    assert.match(run.problem, /can't open/)
  })

  test('from an open chat, only the reviewers open and the chat gets its instructions', async () => {
    const orca = fakeOrca()
    const { id, leadPrompt } = await startRun(request({ leadChat: 'my-chat', selector: 'id:here' }), { orca })
    assert.deepEqual(orca.launched.map(({ agent, workspace, focus }) => [agent, workspace, focus]), [['codex', 'id:here', false]])
    assert.equal(loadRun(id).lead.sessionId, 'my-chat')
    assert.match(leadPrompt, /^The task is the user's request in this chat\.\n\n---\n\n## How we'll work on this/)
    assert.match(orca.launched[0].prompt, /Add a CSV export/)
  })

  test('a long request travels as a file', async () => {
    const orca = fakeOrca()
    const task = `Do this:\n${'say "hi" \\ '.repeat(2000)}`.trim()
    await startRun(request({ task }), { orca })
    for (const { prompt } of orca.launched) {
      assert.ok(prompt.length < 8000)
      assert.equal(readFileSync(prompt.match(/^(.*request\.md)$/m)[1], 'utf8'), task)
    }
  })

  test("the lead is told about the user's uncommitted files", async () => {
    const orca = fakeOrca()
    const workspace = newProject()
    write(workspace, 'notes.txt', 'mine')
    const { id, goal } = await startRun(request({ goal: 'pr', workspace }), { orca })
    assert.equal(goal, 'pr')
    assert.match(orca.launched[1].prompt, /already had uncommitted changes in these files: notes\.txt\. .*Never stash or discard/)
    assert.deepEqual(Object.keys(loadRun(id).start.changes), ['notes.txt'])
  })

  test('a folder with several repositories is worked on as it is, not turned into one', async () => {
    const orca = fakeOrca()
    const workspace = folderWith({ api: newProject(), site: newProject({ remote: false }) })
    write(join(workspace, 'site'), 'notes.txt', 'mine')
    const { id, goal } = await startRun(request({ goal: 'pr', workspace }), { orca })
    assert.equal(goal, 'pr')
    const [reviewer, lead] = orca.launched.map(({ prompt }) => prompt)
    assert.match(lead, /has several inside\. In each one you change, create a branch and open a draft PR, or only the branch if it has no remote/)
    assert.match(lead, /open a draft PR for the review\. In a repository without a remote, just create a branch and commit as you go\./)
    assert.match(lead, new RegExp(`review ${id} <repo folder>\\.\\.\\.\``))
    assert.match(lead, /already had uncommitted changes in these files: site\/notes\.txt\./)
    assert.doesNotMatch(lead, /isn't a Git repository yet/)
    assert.match(reviewer, /several Git repositories inside\. Don't edit files in any of them/)
    assert.deepEqual(Object.entries(loadRun(id).start.repos).map(([repo, { changes }]) => [repo, Object.keys(changes)]).sort(), [['api', []], ['site', ['notes.txt']]])

    // Only a plan needs no commits, so nothing changes for it.
    const plan = await startRun(request({ workspace }), { orca })
    assert.equal(loadRun(plan.id).start.repos, undefined)
    assert.match(orca.launched.at(-1).prompt, /This is planning only/)
  })

  test('work on this branch needs a branch, and remembers which one', async () => {
    const orca = fakeOrca()
    const workspace = newProject()
    git(workspace, 'switch', '-q', '--detach')
    await assert.rejects(startRun(request({ goal: 'current-branch', workspace }), { orca }), /isn't on a branch right now, so there's none to stay on/)
    assert.equal(orca.launched.length, 0)
    await startRun(request({ goal: 'pr', workspace }), { orca })
    git(workspace, 'switch', '-qc', 'feature')
    const { id, goal } = await startRun(request({ goal: 'current-branch', workspace }), { orca })
    assert.deepEqual([goal, loadRun(id).goal, loadRun(id).start.branch], ['current-branch', 'current-branch', 'feature'])
  })

  test('the preview is what the agents get, apart from the request and the run name', async () => {
    const orca = fakeOrca()
    const choices = request({ reviewers: 2, goal: 'pr', workspace: newProject() })
    const { id } = await startRun(choices, { orca })
    const sent = orca.launched.map(({ prompt }) => prompt.replaceAll(id, 'RUN-NAME').replace(choices.task, '(what you type above)'))
    const [lead, reviewer] = await seePrompts({ ...choices, task: undefined })
    const results = [...reviewer.results, ...lead.results]
    assert.deepEqual(results.map(({ text }) => text), sent)
    assert.deepEqual(results.map(({ name }) => name), ['Reviewer A', 'Reviewer B', 'Lead'])
  })

  test('nothing opens for somebody who has stopped waiting', async () => {
    const orca = fakeOrca()
    const workspace = newFolder()
    await assert.rejects(startRun(request({ workspace }), { orca, until: Date.now() - 1 }), /took too long to answer, so nothing was started/)
    assert.equal(orca.launched.length, 0)
    assert.equal(listRuns().some((run) => run.workspace === workspace), false)
  })

  test('mistakes are explained before anything opens', async () => {
    const orca = fakeOrca()
    const fails = (more, message) => assert.rejects(startRun(request(more), { orca }), message)
    await fails({ task: '  \n' }, /Write what you want done/)
    await fails({ lead: 'gemini' }, /The lead must be claude, codex or antigravity\./)
    for (const reviewers of [3, 0, [], ['codex', 'codex', 'codex']]) await fails({ reviewers }, /1 or 2 reviewers/)
    await fails({ reviewers: ['codex', 'gemini'] }, /There's no agent called "gemini"\. Choose from claude, codex, antigravity\./)
    await fails({ reviewers: ['antigravity'] }, /can't find Antigravity on this computer/)
    await fails({ lead: 'antigravity' }, /can't find Antigravity on this computer/)
    await fails({ goal: 'merge' }, /pr, current-branch or plan/)
    orca.installed = ['claude']
    await fails({}, /can't find Codex/)
    assert.equal(orca.launched.length, 0)
  })
})
