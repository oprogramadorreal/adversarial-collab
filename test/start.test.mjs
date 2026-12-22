import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { fakeOrca, newFolder, newProject, write } from './helpers.mjs'
import { startRun } from '../src/start.mjs'
import { listRuns, loadRun } from '../src/store.mjs'

const request = (more) => ({ task: 'Add a CSV export', lead: 'claude', reviewers: 1, goal: 'plan', workspace: newFolder(), ...more })

describe('starting a run', { concurrency: 4 }, () => {
  test('the reviewer is the other agent, opens first, and only the lead takes the focus', async () => {
    for (const [lead, reviewer] of [['claude', 'codex'], ['codex', 'claude']]) {
      const orca = fakeOrca()
      const steps = []
      const { id } = await startRun(request({ lead }), { orca, onStep: (step) => steps.push(step) })
      assert.deepEqual(orca.launched.map(({ agent, focus }) => [agent, focus]), [[reviewer, false], [lead, true]])
      assert.deepEqual([...orca.chats.values()].map((chat) => chat.name), ['Reviewer: Add a CSV export', 'Lead: Add a CSV export'])
      assert.equal(steps.length, 2)
      const run = loadRun(id)
      assert.equal(run.status, 'running')
      assert.equal(run.lead.sessionId, orca.launched[1].id)
      assert.equal(run.reviewers[0].sessionId, orca.launched[0].id)
    }
  })

  test('two reviewers are two chats of the other agent', async () => {
    const orca = fakeOrca()
    const { id } = await startRun(request({ reviewers: 2 }), { orca })
    assert.deepEqual(orca.launched.map((chat) => chat.agent), ['codex', 'codex', 'claude'])
    assert.deepEqual([...orca.chats.values()].map((chat) => chat.name.split(':')[0]), ['Reviewer A', 'Reviewer B', 'Lead'])
    assert.deepEqual(loadRun(id).reviewers.map(({ letter, sessionId }) => [letter, sessionId]), [['A', 'codex-1'], ['B', 'codex-2']])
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
    assert.match(leadPrompt, /^## Working with your reviewer/)
    assert.match(orca.launched[0].prompt, /Add a CSV export/)
  })

  test('a long request travels as a file', async () => {
    const orca = fakeOrca()
    const task = `Do this:\n${'say "hi" \\ '.repeat(1500)}`.trim()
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

  test('mistakes are explained before anything opens', async () => {
    const orca = fakeOrca()
    const fails = (more, message) => assert.rejects(startRun(request(more), { orca }), message)
    await fails({ task: '  \n' }, /Write what you want done/)
    await fails({ lead: 'gemini' }, /claude or codex/)
    await fails({ reviewers: 3 }, /1 or 2 reviewers/)
    await fails({ goal: 'merge' }, /pr or plan/)
    orca.installed = ['claude']
    await fails({}, /can't find Codex/)
    assert.equal(orca.launched.length, 0)
  })
})
