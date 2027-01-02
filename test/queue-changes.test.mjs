// Adding, changing and removing tasks in the queue, and what happens after a restart or a start that went wrong.
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { approve, fakeOrca, git, newFolder, newProject, user, withAntigravity, write } from './helpers.mjs'
import { newHub, newQueue } from './queue-helpers.mjs'
import { ask } from '../src/ask.mjs'
import { chooseModel, chooseReviewers } from '../src/models.mjs'
import { addTask, cancelTask, changeTask, formOf, lastIn, oneBefore, queueAgain, queuedView, queueIn, seenBefore, tasksIn } from '../src/queue.mjs'
import { review } from '../src/review.mjs'
import { changePrompt, resetPrompts, startRun } from '../src/start.mjs'
import { allRuns, createRun, isIn, leadHasTask, listRuns, loadRun, runFolder, updateRun } from '../src/store.mjs'
import { viewOf } from '../src/view.mjs'

const titles = (runs) => runs.map(({ title }) => title)
/** A first plan, and what else is in the queue. Plans need no repository, so they're the quick way. */
const plans = (more) => newQueue({ goal: 'plan', folder: newFolder(), hub: null, ...more })

describe('changing the queue', { concurrency: 6 }, () => {
  test('tasks keep their order, and one that was removed is left out', async () => {
    const { folder, first, add, waiting, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    const third = await add({ task: 'Three', goal: 'plan' })
    const fourth = await add({ task: 'Four', goal: 'plan' })
    assert.deepEqual(titles(queueIn(folder)), ['Two', 'Three', 'Four'])
    assert.equal(lastIn(folder).title, 'Four')
    assert.deepEqual(titles(listRuns().filter(({ workspace }) => workspace === folder)), ['The first thing'], 'nothing else counts as started')

    await cancelTask(third)
    assert.deepEqual(titles(queueIn(folder)), ['Two', 'Four'])
    assert.equal(oneBefore(loadRun(fourth)).previous.id, second)
    await assert.rejects(cancelTask(third), /"Three" was cancelled already/)
    await planned(first)
    await started(second)
    await assert.rejects(cancelTask(second), /"Two" has started already, so it can't be cancelled any more\. Tell its lead instead\./)
    assert.throws(() => formOf(second), /has started already/)
    assert.match(await waiting(fourth), /"Two"/)
    await planned(second)
    await started(fourth)
    assert.equal(loadRun(third).status, 'cancelled', 'and never started')
  })

  test('a task that was about the one before asks again when that one is gone', async () => {
    const { first, add, change, waiting, started, approved, hub } = await newQueue()
    const second = await add({ task: 'Two' })
    const third = await add({ task: 'Three', from: 'previous' })
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await cancelTask(second)
    assert.equal(await waiting(third), 'The task before this one was cancelled, and this one starts from its branch. Edit this task to choose again.')
    await change(third)
    await started(third)
  })

  test('whoever lets one task be merged has not said that about what it is changed to', async () => {
    const { folder, hub, first, add, change, waiting, started, approved } = await newQueue()
    const second = await add({ task: 'Fix a typo in the docs' })
    const third = await add({ task: 'Three', when: 'merged', merge: true, deleteBranch: true })
    const fourth = await add({ task: 'Four', from: 'previous' })
    await change(third, { task: 'Three, better' })
    const { version } = seenBefore(loadRun(second))
    await change(second, { task: 'Remove a feature' })
    const says = () => tasksIn(folder, { runs: allRuns(), isGoing: () => false, viewFor: (run) => viewOf(run), main: null }).filter(({ isQueued }) => isQueued).map(({ note }) => note)
    const again = '"Remove a feature" was changed or started again, and this one merges it. Edit this task to choose again.'
    assert.deepEqual(says(), ['Waits for "The first thing".', again, 'Waits for "Three, better", which waits too.'], 'long before its turn, and only there')
    assert.equal(formOf(third).after, '')
    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await started(second)
    await approved(second, 'b')
    hub.set('b', { isDraft: false })
    assert.equal(await waiting(third), again)
    assert.deepEqual([hub.asked(), Boolean(hub.tip('b'))], [[], true])

    // A form that was open all the time doesn't know that yet.
    await assert.rejects(change(third, { version }), /The queue has changed, and this task would come after "Remove a feature" now/)
    await change(third, { task: 'Three, better' })
    assert.equal(formOf(third).after, second)
    await started(third)
    assert.deepEqual([hub.asked().length, hub.tip('b')], [1, null])
    assert.equal(loadRun(fourth).status, 'queued')
  })

  test('nor about another branch that it works on now', async () => {
    const { first, add, change, waiting, started, approved, committed, hub } = await newQueue()
    const second = await add({ task: 'Two' })
    const third = await add({ task: 'Three', goal: 'current-branch', from: 'previous' })
    const fourth = await add({ task: 'Four', when: 'merged', merge: true })
    const why = () => queuedView(loadRun(fourth), allRuns(), { isNext: false, main: null }).queued.waiting
    const again = '"Three" was changed or started again, and this one merges it. Edit this task to choose again.'
    // What the second one does is on the branch that would be merged, too.
    await change(second, { task: 'Two, better' })
    assert.equal(why(), again)
    await change(second, { task: 'Two' })
    assert.equal(why(), 'Waits for "Three", which waits too.')
    await cancelTask(second)
    await change(third, { task: 'Three', goal: 'current-branch' })
    assert.equal(why(), again, 'without a word changed in the third one')

    await approved(first, 'a')
    hub.set('a', { isDraft: false })
    await started(third)
    await committed(third, 'three.js')
    assert.equal(await waiting(fourth), again)
    assert.deepEqual(hub.asked(), [])
    await change(fourth, { task: 'Four' })
    await started(fourth)
    assert.equal(hub.asked().length, 1)
  })

  test('nor about another try, which can be somewhere else', async () => {
    const orca = fakeOrca(approve)
    const folder = newProject()
    const hub = newHub(folder)
    const request = { task: 'One', lead: 'claude', reviewers: 1, goal: 'current-branch', workspace: folder }
    git(folder, 'switch', '-qc', 'a')
    git(folder, 'push', '-qu', 'origin', 'a')
    hub.open('a', 'main', { isDraft: false })
    orca.failToLaunch = 1
    await assert.rejects(startRun(request, { orca }), /can't open/)
    orca.failToLaunch = 0
    const first = lastIn(folder).id
    const later = { ...request, reviewers: ['codex'], goal: 'pr', when: 'merged', from: 'default', ultracode: [], after: first, version: seenBefore(loadRun(first)).version }
    const next = await addTask({ ...later, task: 'Two', merge: true }, { orca })
    // The same branch, but its commits go to another repository now.
    const other = join(newFolder(), 'other.git')
    git(folder, 'clone', '-q', '--bare', '.', other)
    git(folder, 'remote', 'add', 'other', other)
    git(folder, 'config', 'branch.a.pushRemote', 'other')
    const { id } = await startRun({ ...request, insteadOf: first }, { orca })
    assert.deepEqual([loadRun(first).start.remote, loadRun(id).start.remote], ['origin', 'other'])
    const why = () => queuedView(loadRun(next.id), allRuns(), { isNext: true, main: null }).queued.waiting
    assert.equal(why(), '"One" was changed or started again, and this one merges it. Edit this task to choose again.')
    assert.equal(formOf(next.id).after, '')
    await changeTask(next.id, { ...later, task: 'Two', merge: true, after: id, version: seenBefore(loadRun(id)).version }, { orca })
    assert.equal(why(), 'Waits for "One".')
  })

  test('a changed task starts with what was changed, and in its old place', async () => {
    const { orca, folder, first, add, change, started, planned, textFor } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    await add({ task: 'Three', goal: 'plan' })
    await change(second, { task: 'Another two', lead: 'codex', reviewers: ['claude', 'claude'], goal: 'plan' })
    assert.deepEqual(titles(queueIn(folder)), ['Another two', 'Three'])
    const { task, lead, reviewers, goal } = formOf(second)
    assert.deepEqual({ task, lead, reviewers, goal }, { task: 'Another two', lead: 'codex', reviewers: ['claude', 'claude'], goal: 'plan' })
    await planned(first)
    await started(second)
    assert.match(textFor(second), /^Another two\n/)
    assert.deepEqual(orca.launched.slice(2).map(({ agent }) => agent), ['claude', 'claude', 'codex'])
    await assert.rejects(change(second, { task: 'Too late' }), /has started already, so it can't be changed any more/)
  })

  test('the form of a task still knows what the refiner said about its text', async () => {
    const { add, change } = await plans()
    const second = await add({ task: 'Two', goal: 'plan', wants: 'plan' })
    assert.equal(formOf(second).wants, 'plan')
    await change(second, { task: 'Another two', goal: 'plan', wants: undefined })
    assert.ok(!('wants' in formOf(second)))
  })

  test('what does not go together is refused', async () => {
    const { first, add, change, approved } = await newQueue()
    const together = /Those choices don't go together after "The first thing"/
    await assert.rejects(add({ when: 'merged', from: 'previous' }), together)
    await assert.rejects(add({ merge: true }), together)
    await assert.rejects(add({ deleteBranch: true }), together)
    await assert.rejects(add({ when: 'merged', goal: 'plan', deleteBranch: true }), together)
    await assert.rejects(add({ task: '  ' }), /./)
    await assert.rejects(add({ reviewers: ['claude'] }), /./)
    const second = await add({ goal: 'plan', task: 'A plan' })
    await assert.rejects(add({ when: 'merged' }), /don't go together after "A plan"/)
    await assert.rejects(change(second, { after: second }), /The queue has changed, and this task would come after "The first thing" now/)
    await approved(first, 'a')
    await assert.rejects((await plans()).add({ after: 'nothing-1234' }), /The queue has changed/)
  })

  test('without a task there is nothing to wait for', async () => {
    const request = { task: 'Alone', lead: 'claude', reviewers: ['codex'], goal: 'plan', when: 'finished', from: 'default', ultracode: [], workspace: newFolder(), after: '' }
    await assert.rejects(addTask(request, { orca: fakeOrca() }), /There's no task here that this one could wait for\. Start it as a new task\./)
  })

  test('the tasks to choose from, with how they are', async () => {
    const { folder, first, add, waiting, started, planned, orca } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    const third = await add({ task: 'Three', goal: 'plan', from: 'previous' })
    const list = async () => {
      const chats = await orca.agents()
      return tasksIn(folder, { runs: allRuns(), isGoing: ({ status }) => status === 'running', viewFor: (run) => viewOf(run, { chats }), main: null }).map(({ title, text, isQueued }) => `${title}: ${text}${isQueued ? ' (queued)' : ''}`)
    }
    assert.deepEqual(await list(), ['The first thing: Stopped', 'Two: Next (queued)', 'Three: Queued (queued)'])
    await planned(first)
    await started(second)
    assert.deepEqual(await list(), ['The first thing: Approved', 'Two: Stopped', 'Three: Next (queued)'], 'also the ones that are over')
    await waiting(third)
    const view = queuedView(loadRun(third), allRuns(), { isNext: true, main: null })
    assert.match(view.queued.waiting, /The lead of "Two" stopped before an approval/)
    assert.deepEqual(view.queued.choices.map(({ label, value }) => `${label}: ${value}`), [
      'It can start: When "Two" is finished', 'It starts from: The branch that "Two" is about', 'It finishes with: A plan only', 'Lead: Claude Code', 'Reviewer: Codex'
    ])
    // A task that somebody starts by hand comes in between, and the queue goes on after it.
    await planned(second)
    const { id } = await startRun({ task: 'By hand', lead: 'claude', reviewers: 1, goal: 'plan', workspace: folder }, { orca })
    assert.match(await waiting(third), /"By hand" is still going here/)
    assert.deepEqual((await list()).at(-2), 'By hand: Stopped')
    await planned(id)
    await started(third)
  })
})

describe('when a start goes wrong', { concurrency: 6 }, () => {
  test('several workers at once start it once', async () => {
    const { orca, first, add, look, planned } = await plans()
    const second = await add({ goal: 'plan' })
    await add({ goal: 'plan', task: 'Three' })
    await planned(first)
    await Promise.all([look(), look(), look(), look()])
    assert.equal(loadRun(second).status, 'running')
    assert.equal(orca.launched.length, 4)
  })

  test('a task whose chats could not open waits for the user, and so does the next one', async () => {
    const { orca, folder, first, add, look, waiting, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    const third = await add({ task: 'Three', goal: 'plan', from: 'previous' })
    await planned(first)
    orca.failToLaunch = 3
    await look()
    assert.deepEqual([loadRun(second).status, loadRun(second).problem], ['failed', "codex can't open"])
    assert.equal(await waiting(third), '"Two" couldn\'t start.')
    assert.equal(orca.launched.length, 2, 'it does not try again on its own')

    orca.failToLaunch = 0
    const again = await queueAgain(second, { orca })
    assert.deepEqual(titles(queueIn(folder)), ['Two', 'Three'])
    assert.deepEqual([again.insteadOf, allRuns().find(({ id }) => id === second).replacedBy], [second, again.id])
    await assert.rejects(queueAgain(second, { orca }), /is back in the queue already/)
    await unreadable(again.id, () => assert.rejects(queueAgain(second, { orca }), /is back in the queue already/))
    await started(again.id)
    assert.equal(oneBefore(loadRun(third)).previous.id, again.id)
    await planned(again.id)
    await started(third)
  })

  test('one that could not start can also be taken out', async () => {
    const { orca, first, add, look, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    const third = await add({ task: 'Three', goal: 'plan' })
    await planned(first)
    orca.failToLaunch = 3
    await look()
    orca.failToLaunch = 0
    await cancelTask(second)
    await started(third)
  })

  test('nobody starts a task twice when Orca could not say if the lead got it', async () => {
    const { orca, first, add, look, waiting, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan', lead: 'codex', reviewers: ['claude'] })
    const third = await add({ task: 'Three', goal: 'plan' })
    await planned(first)
    const { launchChat } = orca
    orca.launchChat = async (request) => {
      if (request.agent === 'codex') throw Object.assign(new Error('Orca went away.'), { code: 'prompt_unconfirmed' })
      return launchChat(request)
    }
    await look()
    orca.launchChat = launchChat
    assert.match(await waiting(third), /Nobody knows if the lead of "Two" got its task\. Look at its tab\./)
    await assert.rejects(queueAgain(second, { orca }), /Nobody knows if the lead of "Two" got its task\. Look at its tab first\./)
    await assert.rejects(cancelTask(second), /./)

    // Its chat is there after all, and says so itself.
    orca.chats.set('codex-lost', { id: 'codex-lost', agent: 'codex', state: 'done', entries: [user(`Two\n\ncollab.mjs ask ${second} <file>`)] })
    assert.match(await waiting(third), /lead of "Two" stopped before an approval/)
    assert.equal(loadRun(second).status, 'running')
    await assert.rejects(queueAgain(second, { orca, isSure: true }), /is going after all/)
    await planned(second)
    await started(third)
  })

  test('after the user looked, it can start again all the same', async () => {
    const { orca, first, add, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan', lead: 'codex', reviewers: ['claude'] })
    await planned(first)
    await updateRun(second, (run) => {
      // As a worker leaves it that Orca stopped while the lead was opening.
      Object.assign(run, { status: 'starting', startedAt: Date.now() - 6 * 60_000 })
      run.lead.step = 'sending'
    })
    const again = await queueAgain(second, { orca, isSure: true })
    await started(again.id)
    assert.equal(orca.launched.filter(({ agent }) => agent === 'codex').length, 2)
  })

  /** Does something while nobody can read this run. */
  async function unreadable(id, action) {
    const file = join(runFolder(id), 'run.json')
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, '{')
    await action()
    writeFileSync(file, text)
  }

  test('a first task that could not start hands its place to the next try', async () => {
    const orca = fakeOrca(approve)
    const folder = newFolder()
    orca.failToLaunch = 1
    const request = { lead: 'claude', reviewers: 1, goal: 'plan', workspace: folder }
    await assert.rejects(startRun({ ...request, task: 'One' }, { orca }), /can't open/)
    orca.failToLaunch = 0
    const failed = lastIn(folder).id
    const next = await addTask({ ...request, task: 'Two', reviewers: ['codex'], when: 'finished', from: 'previous', ultracode: [], after: failed }, { orca })
    const { id } = await startRun({ ...request, task: 'One, better', insteadOf: failed }, { orca })
    assert.equal(oneBefore(loadRun(next.id)).previous.id, id)
    assert.deepEqual(listRuns().filter(({ workspace }) => workspace === folder).map((run) => run.id), [id])
    assert.equal(oneBefore(loadRun(next.id)).lost, 'was started again with another text', 'what was chosen about the first one is not about this one')
    assert.equal(formOf(next.id).after, '')
  })

  test('another try starts once, also when the form is sent again', async () => {
    const orca = fakeOrca(approve)
    const folder = newFolder()
    const request = { task: 'One', lead: 'claude', reviewers: 1, goal: 'plan', workspace: folder }
    orca.failToLaunch = 1
    await assert.rejects(startRun(request, { orca }), /can't open/)
    orca.failToLaunch = 0
    const retry = { ...request, insteadOf: lastIn(folder).id }
    const both = await Promise.allSettled([startRun(retry, { orca }), startRun(retry, { orca })])
    assert.deepEqual(both.map(({ status }) => status).sort(), ['fulfilled', 'rejected'])
    const again = /"One" has started already\. Go back to the last task to see it\. If you want this one too, press New task there\./
    await assert.rejects(startRun(retry, { orca }), again)
    await unreadable(lastIn(folder).id, () => assert.rejects(startRun(retry, { orca }), again))
    // Or the first one got its task after all.
    await assert.rejects(startRun({ ...retry, insteadOf: lastIn(folder).id }, { orca }), again)
    assert.equal(listRuns().filter(({ workspace }) => workspace === folder).length, 1)
    assert.equal(orca.launched.length, 2)
    // Without its file, nobody can tell.
    rmSync(runFolder(retry.insteadOf), { recursive: true })
    await assert.rejects(startRun(retry, { orca }), /Nobody can tell if this task has started already\. Look for its tabs first\. If there are none, start it as a new task\./)
    assert.equal(orca.launched.length, 2)
  })

  /** A second task whose first chat takes so long to open that it looks as if Orca was gone. `meanwhile` happens before that chat is there. */
  async function slowly(meanwhile) {
    const { orca, first, add, look, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan', lead: 'codex', reviewers: ['claude'] })
    await planned(first)
    const { launchChat } = orca
    orca.launchChat = async (request) => {
      orca.launchChat = launchChat
      await updateRun(second, (run) => void (run.startedAt -= 6 * 60_000))
      await meanwhile(second, orca)
      return launchChat(request)
    }
    await look()
    return { orca, second, look, leads: () => orca.launched.filter(({ agent }) => agent === 'codex').length - 1 }
  }

  test('a lead that says it has its task while another try gets ready keeps it', async () => {
    const isOver = (id) => assert.rejects(ask(id, 'Hello'), /This task was started again in another chat, so it's over in this one\. Change nothing more, and tell the user\./)
    /** As after a start where nobody knows if the message arrived. */
    const unclear = (id) => updateRun(id, (run) => {
      Object.assign(run, { status: 'starting', createdAt: Date.now() - 6 * 60_000, ...(run.startedAt && { startedAt: Date.now() - 6 * 60_000 }) })
      run.lead.step = 'sending'
    })
    const orca = fakeOrca(approve)
    const folder = newFolder()
    const request = { task: 'One', lead: 'claude', reviewers: 1, goal: 'plan', workspace: folder }
    const { id } = await startRun(request, { orca })
    await unclear(id)
    const { installedAgents } = orca
    orca.installedAgents = async () => {
      await updateRun(id, leadHasTask)
      return installedAgents()
    }
    await assert.rejects(startRun({ ...request, insteadOf: id }, { orca }), /"One" has started already/)
    assert.deepEqual([listRuns().filter(isIn(folder)).map((run) => [run.id, run.status]), orca.launched.length], [[[id, 'running']], 2])
    orca.installedAgents = installedAgents
    await unclear(id)
    const { id: again } = await startRun({ ...request, insteadOf: id }, { orca })
    await isOver(id)
    assert.deepEqual([loadRun(id).status, loadRun(again).status], ['starting', 'running'])

    // The same in the queue, when its first command is just being saved.
    const { orca: other, folder: here, first, add, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    await planned(first)
    await started(second)
    await unclear(second)
    // Orca can't show its chat, so only the lead itself can say it.
    other.chats.delete(loadRun(second).lead.sessionId)
    let goOn
    const saving = updateRun(second, async (run) => {
      await new Promise((resolve) => (goOn = resolve))
      leadHasTask(run)
    })
    while (!goOn) await sleep(5)
    const trying = queueAgain(second, { orca: other, isSure: true })
    await sleep(300)
    goOn()
    await saving
    await assert.rejects(trying, /"Two" is going after all/)
    assert.deepEqual(allRuns().filter(isIn(here)).map((run) => run.id).sort(), [first, second].sort())
    await unclear(second)
    await queueAgain(second, { orca: other, isSure: true })
    await isOver(second)
  })

  test('a start that only takes long is not started again', async () => {
    const { second, leads } = await slowly(async (id, orca) => {
      for (const isSure of [false, true]) await assert.rejects(queueAgain(id, { orca, isSure }), /"Two" is still opening its chats. Give it a moment./)
      const { task, workspace } = loadRun(id)
      await assert.rejects(startRun({ task, workspace, lead: 'codex', reviewers: 1, goal: 'plan', insteadOf: id }, { orca }), /is still opening its chats/)
    })
    assert.deepEqual([loadRun(second).status, leads()], ['running', 1])
  })

  test('when the computer slept in the middle, only one of the two leads gets the task', async () => {
    let again
    const { second, leads, look } = await slowly(async (id, orca) => {
      const longAgo = new Date(Date.now() - 60 * 60_000)
      utimesSync(join(runFolder(id), 'opening'), longAgo, longAgo)
      again = await queueAgain(id, { orca })
    })
    assert.deepEqual([loadRun(second).status, loadRun(second).problem, leads()], ['failed', 'It was started again in the meantime.', 0])
    await look()
    assert.deepEqual([loadRun(again.id).status, leads()], ['running', 1])
  })

  test('nor do both get it when that happens in the same moment', async () => {
    const { orca, first, add, look, planned } = await plans({ orca: withAntigravity(fakeOrca(approve)) })
    const second = await add({ task: 'Two', goal: 'plan', lead: 'antigravity', reviewers: ['codex'] })
    await planned(first)
    const { rename } = orca
    let trying
    // The last thing before the lead opens.
    orca.rename = async () => {
      orca.rename = rename
      await updateRun(second, (run) => void (run.startedAt -= 6 * 60_000))
      const longAgo = new Date(Date.now() - 60 * 60_000)
      utimesSync(join(runFolder(second), 'opening'), longAgo, longAgo)
      queueMicrotask(() => (trying = queueAgain(second, { orca }).catch((error) => error)))
    }
    await look()
    await trying
    await look()
    assert.equal(orca.launched.filter(({ agent }) => agent === 'antigravity').length, 1)
    assert.equal(allRuns().filter((run) => [run.id, run.insteadOf].includes(second) && run.status === 'running').length, 1)
  })

  test('a lead also hears that it is over when that could only be saved in the new run', async () => {
    const { orca, first, add, started, planned } = await plans()
    const second = await add({ task: 'Two', goal: 'plan' })
    await planned(first)
    await started(second)
    // As a command leaves it that stopped right after that.
    const { id, ...old } = loadRun(second)
    createRun({ ...old, status: 'queued', insteadOf: id })
    for (const tried of [ask(id, 'Hello', { orca }), review(id, { orca, plan: write(newFolder(), 'plan.md', '1. Do it.\n') })]) await assert.rejects(tried, /This task was started again in another chat/)
    assert.equal(loadRun(second).rounds.length, 0)
  })

  test('a lead that got its task counts, whatever the launch ended with', async () => {
    for (const code of ['orca_failed', 'agent_session_operation_unknown', 'not_a_chat', 'runtime_unavailable']) {
      const { orca, first, add, look, waiting, planned } = await plans()
      const second = await add({ task: 'Two', goal: 'plan', lead: 'codex', reviewers: ['claude'] })
      const third = await add({ task: 'Three', goal: 'plan' })
      await planned(first)
      const { launchChat } = orca
      orca.launchChat = async (request) => {
        const id = await launchChat(request)
        if (request.agent !== 'codex') return id
        // The stand-in gives the same names in every test.
        const chat = orca.chats.get(id)
        orca.chats.delete(id)
        orca.chats.set(`codex-${code}`, Object.assign(chat, { id: `codex-${code}` }))
        throw Object.assign(new Error('?'), { code })
      }
      await look()
      orca.launchChat = launchChat
      assert.deepEqual([loadRun(second).status, loadRun(second).lead.step], ['failed', 'sending'], code)
      assert.match(await waiting(third), /lead of "Two" stopped before an approval/)
      assert.deepEqual([loadRun(second).status, loadRun(second).lead.sessionId], ['running', `codex-${code}`])
      await assert.rejects(queueAgain(second, { orca, isSure: true }), /is going after all/)
    }
  })
})

describe('settings of its own', () => {
  test('what is chosen for other tasks later does not change one in the queue', async () => {
    const orca = withAntigravity(fakeOrca(approve))
    const { first, add, change, started, planned, textFor } = await plans({ orca })
    chooseModel('lead', 'claude', { model: 'opus', effort: 'high' })
    chooseModel('A', 'codex', { model: 'luna', effort: 'low' })
    changePrompt('lead', 'MINE {{task}} {{rules}} {{ask}} {{review}}')
    const chosen = { lead: { claude: { model: 'opus', effort: 'high', ultracode: true } }, A: { codex: { model: 'luna', effort: 'low' } } }
    const second = await add({ goal: 'plan', chosen, ultracode: ['lead'] })
    const third = await add({ goal: 'plan', task: 'Three', chosen: { A: { codex: { model: 'astra', effort: 'high' } } }, texts: { lead: null, reviewer: 'ONLY THIS ONE {{task}} {{rules}}' } })

    chooseModel('lead', 'claude', { model: 'haiku', effort: '' })
    chooseModel('A', 'codex', { model: 'astra', effort: 'ultra' })
    chooseReviewers({ A: 'antigravity', B: 'antigravity' })
    changePrompt('lead', 'NEWER {{task}} {{rules}} {{ask}} {{review}}')
    changePrompt('reviewer', 'NEWER {{task}} {{rules}}')
    await change(third, { goal: 'plan', task: 'Three', ...formOf(third) })

    await planned(first)
    await started(second)
    const [reviewer, lead] = orca.launched.slice(2)
    assert.deepEqual([lead.agent, lead.model, lead.effort], ['claude', 'opus', 'high'])
    assert.deepEqual([reviewer.agent, reviewer.model, reviewer.effort], ['codex', 'luna', 'low'])
    assert.match(textFor(second), /^MINE The next thing/)
    assert.doesNotMatch(textFor(second, 'A'), /NEWER/)
    assert.deepEqual(orca.commands.map(({ text }) => text).filter((text) => text.endsWith('ultracode')).length, 1)

    await planned(second)
    await started(third)
    assert.equal(orca.launched.at(-2).model, 'astra')
    assert.doesNotMatch(textFor(third), /MINE|NEWER/, 'the original, because that was chosen for it')
    assert.match(textFor(third, 'A'), /^ONLY THIS ONE Three/)
    resetPrompts(['lead', 'reviewer'])
  })
})
