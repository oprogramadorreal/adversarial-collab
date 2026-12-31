import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { before, describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { approve, assistant, block, commit, fakeGitHub, fakeOrca, folderWith, git, lateBy, newFolder, newProject, newRun, projectOnGitHub, tools, user, verdict, withAntigravity, work, write } from './helpers.mjs'
import { ask } from '../src/ask.mjs'
import { review, verdictIn } from '../src/review.mjs'
import { loadRun, resume, stopsOf, updateRun } from '../src/store.mjs'

/** A plan-only run with its plan file: the same rounds and verdicts, without Git. */
async function planRun(answer, options) {
  const made = await newRun({ orca: fakeOrca(answer), ...options })
  const plan = write(newFolder(), 'plan.md', '1. Do it.\n')
  return { ...made, plan, again: (more) => review(made.id, { orca: made.orca, plan, ...more }) }
}

const isReminder = (text) => text.includes("I can't be sure of your verdict")

describe('verdicts', { concurrency: 8 }, () => {
  test('only the last line counts, with this code and this exact commit', () => {
    const id = 'a'.repeat(40)
    const read = (text) => verdictIn(text, 'r1-ab12', id)
    assert.equal(read(`Fine.\nVERDICT: APPROVE r1-ab12 ${id}`), 'APPROVE')
    assert.equal(read(`**VERDICT: BLOCK r1-ab12 ${id}**\n`), 'BLOCK')
    assert.equal(read(`- verdict: approve \`r1-ab12\` \`${id}\``), 'APPROVE')
    assert.equal(read(`Done.\n\`\`\`\nVERDICT: BLOCK r1-ab12 ${id}\n\`\`\`\n`), 'BLOCK')
    assert.equal(read(`VERDICT: APPROVE r1-ab12 ${id}\nVERDICT: APPROVE r1-ab12 ${id}`), 'APPROVE')
    assert.equal(read(`VERDICT: APPROVE r1-zzzz ${id}`), null, 'another code')
    assert.equal(read(`VERDICT: APPROVE r1-ab12 ${'b'.repeat(40)}`), null, 'another commit')
    assert.equal(read(`VERDICT: APPROVE r1-ab12 ${id.slice(0, 10)}`), null, 'only part of the commit')
    assert.equal(read(`VERDICT: APPROVE r1-ab12 ${id}\n\nB1 is still open.`), null, 'not the last word')
    assert.equal(read(`I would write "VERDICT: APPROVE r1-ab12 ${id}" if it worked.`), null, 'quoted in a sentence')
    assert.equal(read(`B1. I can't agree to this:\n> VERDICT: APPROVE r1-ab12 ${id}`), null, 'quoted on its own line')
    assert.equal(read(`VERDICT: APPROVE r1-ab12 ${id}\nVERDICT: BLOCK r1-ab12 ${id}`), null, 'both')
    assert.equal(read(`VERDICT: APPROVE r1-ab12 ${id}\n不批准`), null, 'taken back in another language')
    assert.equal(read(`不 VERDICT: APPROVE r1-ab12 ${id}`), null, 'denied in another language')
    assert.equal(read(`✅ VERDICT: APPROVE r1-ab12 ${id} ✅\n\n---`), 'APPROVE')
    assert.equal(read('Looks good to me, ship it!'), null)
    assert.equal(read(undefined), null)
  })

  test('approve: the run is approved, and the approved text is kept', async () => {
    const { id, plan, again } = await planRun(approve)
    const text = await again()
    assert.match(text, /^APPROVED: plan [0-9a-f]{16} \(round 1\)/)
    assert.match(text, /Reviewer \(Codex\): APPROVE ──\nTried three things/)
    const copy = text.match(/word for word: (.*)$/)[1]
    assert.equal(readFileSync(copy, 'utf8'), readFileSync(plan, 'utf8'))
    assert.equal(loadRun(id).status, 'approved')

    writeFileSync(copy, '1. Do something else.\n')
    assert.match(await again(), /^APPROVED[^]*Nothing has changed since this verdict/)
    assert.equal(readFileSync(copy, 'utf8'), readFileSync(plan, 'utf8'), 'nobody can edit what was approved')
  })

  test('block: the reasons come back, and the next round asks about the open points', async () => {
    const { id, orca, plan, again } = await planRun(block)
    const text = await again()
    assert.match(text, /^BLOCKED: plan [^]*B1, app\.js:1[^]*Next: for each blocking point, change the plan or answer it/)
    assert.equal(loadRun(id).status, 'running')
    assert.doesNotMatch(orca.sent[0].text, /earlier blocking points/)

    write(join(plan, '..'), 'plan.md', '1. Do it better.\n')
    orca.answer = approve
    assert.match(await again(), /^APPROVED: .*round 2/)
    assert.match(orca.sent[1].text, /1\. Do it better\.[^]*For each of your earlier blocking points/)
  })

  test('both reviewers have to approve', async () => {
    const { id, orca, again } = await planRun((text, chat) => (chat.id === 'codex-1' ? approve : block)(text), { reviewers: 2 })
    assert.match(await again(), /^BLOCKED[^]*Reviewer A \(Codex\): APPROVE[^]*Reviewer B \(Codex\): BLOCK/)
    orca.answer = approve
    assert.match(await again({ note: 'It is right, see the test.' }), /^APPROVED/)
    assert.equal(loadRun(id).status, 'approved')
    const marks = orca.sent.map((message) => message.text.match(/^\[(\S+)\] Review request/)[1])
    assert.equal(new Set(marks).size, 4, 'every request has its own code')
  })

  test('two different agents both have to approve too, whoever leads', async () => {
    for (const [lead, reviewers, names] of [
      ['claude', ['antigravity', 'codex'], ['Antigravity', 'Codex']],
      ['codex', ['claude', 'antigravity'], ['Claude Code', 'Antigravity']],
      ['antigravity', ['codex', 'claude'], ['Codex', 'Claude Code']],
      ['claude', ['antigravity', 'antigravity'], ['Antigravity', 'Antigravity']]
    ]) {
      const orca = withAntigravity(fakeOrca((text, chat) => (chat.id.endsWith('-1') ? approve : block)(text)))
      const { id, again } = await planRun(null, { orca, lead, reviewers })
      assert.match(await again(), new RegExp(`^BLOCKED[^]*Reviewer A \\(${names[0]}\\): APPROVE[^]*Reviewer B \\(${names[1]}\\): BLOCK`))
      orca.answer = approve
      assert.match(await again({ note: 'It is right, see the test.' }), /^APPROVED/)
      assert.equal(loadRun(id).status, 'approved')
      assert.deepEqual(orca.sent.map(({ id, agent }) => [id, agent]), [0, 1, 0, 1].map((index) => [`${reviewers[index]}-${index + 1}`, reviewers[index]]))
    }
  })

  test("one reviewer can't give the other one's verdict", async () => {
    let first
    const { again } = await planRun((text, chat) => {
      if (chat.id === 'codex-1') return approve((first = text))
      return `Same as A.\n${verdict('APPROVE', first)}`
    }, { reviewers: 2 })
    assert.match(await again(), /^NO VERDICT[^]*Reviewer A \(Codex\): APPROVE[^]*Reviewer B \(Codex\): no verdict/)
  })

  test('an unreadable verdict gets one reminder, and keeps its reasons', async () => {
    const { orca, again } = await planRun((text) => (isReminder(text) ? verdict('BLOCK', text) : 'B1: it breaks. So, no.'))
    assert.match(await again(), /^BLOCKED[^]*BLOCK ──\nB1: it breaks\. So, no\.\n\nVERDICT: BLOCK/)
    assert.equal(orca.sent.length, 2)
  })

  test('after one reminder it is no verdict, which is not an approval', async () => {
    const { id, orca, again } = await planRun(() => 'Looks good to me!')
    assert.match(await again(), /^NO VERDICT: .*not an approval/)
    assert.equal(orca.sent.length, 2)
    assert.equal(loadRun(id).status, 'running')
    orca.answer = approve
    assert.match(await again(), /^APPROVED: .*round 2/, 'trying again is a new round')
  })

  test('a reviewer stopped by the user is not pushed for a verdict', async () => {
    const { orca, again } = await planRun(() => ({ reply: 'I was reading…', outcome: 'cancellation' }))
    assert.match(await again(), /^NO VERDICT[^]*I was reading…\n\n\[Its turn ended early: cancellation\.\]/)
    assert.equal(orca.sent.length, 1)
  })

  test('an approval from a turn that was stopped does not count', async () => {
    const { orca, again } = await planRun((text) => ({ reply: approve(text), outcome: 'cancellation' }))
    assert.match(await again(), /^NO VERDICT[^]*Reviewer \(Codex\): no verdict/)
    assert.equal(orca.sent.length, 1)
  })

  test("a verdict that isn't certain is asked for once more", async () => {
    for (const answer of [
      (text) => ({ reply: approve(text), turn: 'shared' }),
      (text) => ({ reply: approve(text), status: 'unproven', reason: 'receipt_unavailable' }),
      (text, chat) => (chat.entries.push(assistant('The background check failed.')), approve(text)),
      (text, chat) => (chat.entries.push(assistant(verdict('BLOCK', text))), approve(text)),
      (text, chat) => (chat.entries.push(assistant(approve(text))), `Not yet.\n${verdict('BLOCK', text)}`)
    ]) {
      const { orca, again } = await planRun((text, chat) => (isReminder(text) ? block(text) : answer(text, chat)))
      assert.match(await again(), /^BLOCKED[^]*Tried three things[^]*B1, app\.js:1/)
      assert.equal(orca.sent.length, 2)
    }
  })

  test('what a chat says later cannot change its verdict', async () => {
    // With 99 entries in between, only the later talk can still be read. Then the reviewer has to confirm.
    for (const [between, messages] of [[0, 1], [98, 2], [99, 2]]) {
      const { orca, again } = await planRun((text, chat) => {
        const code = text.match(/^\[(\S+)\]/)[1]
        const question = `For ${code}, what would an approval look like?`
        if (!isReminder(text)) chat.entries.push(user(question), ...tools(between), assistant(verdict('APPROVE', text)))
        return block(text)
      })
      assert.match(await again(), /^BLOCKED[^]*B1, app\.js:1/)
      assert.equal(orca.sent.length, messages)
    }
  })

  test('an answer to somebody else is not the verdict', async () => {
    for (const [length, seesItRun] of [[3, false], [3, true], [150, true]]) {
      const { orca, again } = await planRun((text, chat) => {
        if (isReminder(text)) return block(text)
        // The review ended without a word, and then the user asked something.
        chat.entries.push(...tools(length), user('What would an approval look like?'), assistant(verdict('APPROVE', text)))
        return { outcome: 'success' }
      })
      const slow = lateBy(orca, 'wait', async () => ({ status: 'timed_out', stage: 'turn_running' }))
      assert.match(await again({ orca: seesItRun ? slow : orca }), /^BLOCKED[^]*B1, app\.js:1/)
      assert.equal(orca.sent.length, 2)
    }
  })

  test('a very long review needs no reminder when the command sees it end', async () => {
    const { orca, again } = await planRun((text, chat) => {
      if (isReminder(text)) return approve(text)
      chat.entries.push(...tools(150), assistant(approve(text)))
      return { outcome: 'success' }
    })
    const seesItRun = () => lateBy(orca, 'wait', async () => ({ status: 'timed_out', stage: 'turn_running' }))
    assert.match(await again({ orca: seesItRun() }), /^APPROVED/)
    assert.equal(orca.sent.length, 1)

    // It didn't see it end if Orca was away in between.
    const away = lateBy(seesItRun(), 'read', async () => {
      throw Object.assign(new Error('Orca is restarting'), { code: 'runtime_unavailable' })
    })
    assert.match(await again({ orca: away, note: 'Once more.' }), /^APPROVED/)
    assert.equal(orca.sent.length, 3)
  })

  test('a verdict is kept while the other reviewer is still working', async () => {
    const { orca, again } = await planRun((text, chat) => (chat.id === 'codex-1' ? approve(text) : { working: true }), { reviewers: 2 })
    assert.match(await again({ waitSeconds: 0 }), /^STILL WORKING[^]*Reviewer A \(Codex\) is done[^]*Reviewer B \(Codex\) hasn't finished/)
    orca.chats.get('codex-1').entries.push(user('Something else'), ...tools(150))
    orca.answer = approve
    assert.match(await again(), /^APPROVED/)
    assert.equal(orca.sent.length, 2)
  })

  test('a slow command cannot undo what a newer one saved', async () => {
    const { id, orca, again } = await planRun((text) => (isReminder(text) ? approve(text) : 'Looks good to me!'))
    const slow = lateBy(orca, 'read', () => again())
    assert.match(await again({ orca: slow }), /^APPROVED[^]*Tried three things/)
    assert.equal(orca.sent.length, 2)
    assert.equal(loadRun(id).rounds[0].verdicts.A.verdict, 'APPROVE')
  })

  test('a slow command picks up from where a newer one is', async () => {
    for (const reviewers of [1, 2]) {
      const { orca, again } = await planRun((text) => (isReminder(text) ? { working: true } : 'Looks good to me!'), { reviewers })
      // Only what it hears from the first reviewer is wrong by then.
      const slow = lateBy(orca, 'wait', async () => {
        assert.match(await again({ waitSeconds: 0 }), /^STILL WORKING/)
        orca.answer = approve
        return { status: 'refused', message: 'This is about the first request.' }
      })
      assert.match(await again({ orca: slow }), /^APPROVED: .*round 1/)
      assert.equal(orca.sent.length, 2 * reviewers)
    }
  })

  test('repeating the command resumes the round, then shows it again', async () => {
    const { orca, again } = await planRun(() => ({ working: true }))
    assert.match(await again({ waitSeconds: 0, note: 'See the log.' }), /^STILL WORKING/)
    orca.answer = block
    const text = await again()
    assert.match(text, /^BLOCKED: .*round 1/)
    assert.match(await again(), /^BLOCKED: .*round 1[^]*Nothing has changed since this verdict/)
    assert.equal(orca.sent.length, 1)
    assert.match(await again({ note: 'New evidence.' }), /^BLOCKED: .*round 2/)
    assert.match(orca.sent[1].text, /From the lead:\nNew evidence\./)
  })

  test('a command that died while sending can be repeated safely', async () => {
    // Without its receipt nobody knows how that turn ended, so that reviewer confirms its verdict.
    for (const [crash, messages] of [['before', 2], ['after', 3]]) {
      const { orca, again } = await planRun(approve, { reviewers: 2 })
      orca.crash = crash
      await assert.rejects(again(), /died/)
      assert.match(await again(), /^APPROVED: .*round 1/)
      assert.equal(orca.sent.length, messages, crash)
    }
  })

  test('a review that stays blocked goes on by itself until the latest version is approved', async () => {
    const { id, orca, plan, again } = await planRun(block, { reviewers: 2 })
    const change = (text) => write(join(plan, '..'), 'plan.md', text)
    // The first one is convinced early. That's not enough.
    orca.answer = (text, chat) => (chat.id === 'codex-1' ? approve(text) : block(text))
    for (const number of [1, 2, 3, 4]) {
      change(`version ${number}`)
      const text = await again()
      assert.match(text, new RegExp(`^BLOCKED: .*\\(round ${number}\\)[^]*run review again[^]*on your own`))
      assert.doesNotMatch(text, /NEEDS HUMAN|extra-rounds|tell the user/)
      assert.equal(loadRun(id).status, 'running')
      assert.equal(orca.sent.length, number * 2, 'both judge every version')
    }
    // The same version again is the same verdict, and nobody is asked twice.
    assert.match(await again(), /^BLOCKED: .*round 4[^]*Nothing has changed/)
    assert.equal(orca.sent.length, 8)
    orca.answer = approve
    change('version 5')
    assert.match(await again(), /^APPROVED: .*\(round 5\)/)
    assert.match(await again(), /If you know of a problem in it yourself, it isn't ready/)
    const { status, rounds } = loadRun(id)
    assert.deepEqual([status, rounds.map(({ result }) => result).join()], ['approved', 'blocked,blocked,blocked,blocked,approved'])
    assert.equal(rounds.at(-1).plan, 'version 5')
    assert.ok(orca.sent.every(({ text }) => !/round \d+ of/.test(text)), 'no reviewer sees a last round coming')
    // Work after an approval needs its own, however many rounds there were.
    orca.answer = block
    change('version 6')
    assert.match(await again(), /^BLOCKED: .*\(round 6\)/)
    assert.equal(loadRun(id).status, 'running')
    change('version 5')
    assert.match(await again(), /^BLOCKED: .*\(round 7\)/, 'and an older approval no longer counts')
  })

  test('the option for more rounds is still accepted, and changes nothing', async () => {
    const { id, orca, plan, again } = await planRun(block)
    await again()
    const before = loadRun(id)
    const run = promisify(execFile)
    const { stdout } = await run(process.execPath, [fileURLToPath(new URL('../collab.mjs', import.meta.url)), 'review', id, plan, '--extra-rounds', '2'])
    assert.match(stdout, /^BLOCKED: .*\(round 1\)[^]*Nothing has changed/)
    assert.deepEqual(loadRun(id), before)
    assert.equal(orca.sent.length, 1)
  })

  test('evidence is enough for another round on the same version', async () => {
    const { orca, again } = await planRun(block)
    for (const note of ['one', 'two', 'three', 'four']) await again({ note })
    assert.match(orca.sent.at(-1).text, /round 4\n[^]*From the lead:\nfour/)
  })

  test("a reviewer that can't answer isn't hidden behind the other one's block", async () => {
    const { orca, again } = await planRun(block, { reviewers: 2 })
    orca.chats.get('codex-2').isGone = true
    assert.match(await again(), /^BLOCKED[^]*First: Reviewer B \(Codex\) gave no verdict[^]*stop and tell the user[^]*Next: for each blocking point/)
  })

  test('a run that an older version stopped after three rounds can go on', async () => {
    for (const isSame of [true, false]) {
      const { id, orca, plan, again } = await planRun(block)
      for (const text of ['one', 'two', 'three']) {
        write(join(plan, '..'), 'plan.md', text)
        await again()
      }
      await updateRun(id, (run) => Object.assign(run, { maxRounds: 3, status: 'needs-human' }))
      if (!isSame) write(join(plan, '..'), 'plan.md', 'four')
      assert.match(await again(), isSame ? /^BLOCKED: .*round 3/ : /^BLOCKED: .*round 4/)
      assert.equal(loadRun(id).status, 'running')
      assert.equal(orca.sent.length, isSame ? 3 : 4)
    }
  })

  test('a slow command leaves a round alone when a newer one replaced it', async () => {
    const { orca, plan, again } = await planRun(() => 'Looks good to me!')
    const slow = lateBy(orca, 'read', async () => {
      write(join(plan, '..'), 'plan.md', '1. Do it better.\n')
      orca.answer = approve
      assert.match(await again(), /^APPROVED: .*round 2/)
    })
    assert.match(await again({ orca: slow }), /^OUTDATED: .*round 1.*A newer review replaced it/)
    assert.equal(orca.sent.length, 2)
  })

  test("a slow command doesn't show an old approval when a newer round blocked the same plan", async () => {
    const { orca, again } = await planRun(approve)
    const slow = lateBy(orca, 'read', async () => {
      assert.match(await again(), /^APPROVED: .*round 1/)
      orca.answer = block
      assert.match(await again({ note: 'I found a problem myself.' }), /^BLOCKED: .*round 2/)
    })
    const text = await again({ orca: slow })
    assert.match(text, /^OUTDATED: .*round 1.*A newer review replaced it/)
    assert.doesNotMatch(text, /APPROVE/)
  })

  test("a reviewer whose chat is gone doesn't hold back the other one", async () => {
    const { id, orca, again } = await planRun(approve, { reviewers: 2 })
    orca.chats.get('codex-1').isGone = true
    assert.match(await again(), /^NO VERDICT[^]*Reviewer A \(Codex\): no verdict ──\nNo answer\. Its chat is gone\.[^]*Reviewer B \(Codex\): APPROVE/)
    assert.equal(orca.sent.length, 1)
    assert.equal(loadRun(id).rounds[0].result, 'no-answer')
  })

  test('a chat that disappears during the review is noticed', async () => {
    const { again } = await planRun((text, chat) => {
      chat.isGone = true
      return approve(text)
    })
    assert.match(await again(), /^NO VERDICT[^]*Its chat is gone\./)
  })

  test("a problem with one reviewer doesn't lose the other one's verdict", async () => {
    const { id, orca, again } = await planRun(approve, { reviewers: 2 })
    const broken = { ...orca, read: async (chat) => {
      if (chat === 'codex-2') throw new Error('Something is wrong here.')
      await sleep(50)
      return orca.read(chat)
    } }
    await assert.rejects(again({ orca: broken }), /Something is wrong here/)
    assert.match(loadRun(id).rounds[0].verdicts.A.reply, /VERDICT: APPROVE/)
    orca.chats.get('codex-1').entries.push(user('Something else'), ...tools(150))
    assert.match(await again(), /^APPROVED/)
    assert.equal(orca.sent.length, 2)
  })

  test('a change during any round only needs another one', async () => {
    const { id, orca, plan, again } = await planRun(block)
    const change = (text) => write(join(plan, '..'), 'plan.md', text)
    for (const text of ['one', 'two', 'three']) {
      change(text)
      await again()
    }
    orca.answer = () => ({ working: true })
    change('four')
    await again({ waitSeconds: 0 })
    orca.answer = approve
    change('five')
    assert.match(await again(), /^APPROVED: .*round 5/)
    assert.deepEqual(loadRun(id).rounds.slice(3).map(({ result }) => result), ['outdated', 'approved'])
  })

  test('says when a reviewer waits for the user, and when its chat was cleared', async () => {
    const { orca, again } = await planRun(() => ({ blockedOn: 'permission' }))
    assert.match(await again({ waitSeconds: 0 }), /waiting for the user to approve something in its tab/)
    orca.answer = () => ({ status: 'fenced', reason: 'context_replaced' })
    assert.match(await again(), /^NO VERDICT[^]*chat was cleared/)
  })

  test('changing the plan during the review cancels the verdict', async () => {
    const { id, orca, plan, again } = await planRun()
    orca.answer = (text) => {
      write(join(plan, '..'), 'plan.md', '1. Something else.\n')
      return approve(text)
    }
    assert.match(await again(), /^OUTDATED: .*The plan changed during the review\.[^]*Next: run review again/)
    assert.equal(loadRun(id).status, 'running')
  })

  test('a long plan travels as a file, with the verdict lines', async () => {
    const { orca, plan, again } = await planRun((text) => approve(readFileSync(text.split('\n').at(-1), 'utf8')))
    write(join(plan, '..'), 'plan.md', 'One more step.\n'.repeat(2000))
    assert.match(await again(), /^APPROVED/)
    assert.ok(orca.sent[0].text.length < 1000)
  })

  test('the reviewers get the plan as it is', async () => {
    const { orca, plan, again } = await planRun(approve)
    write(join(plan, '..'), 'plan.md', '    npm test\n\n1. Do it.\n')
    await again()
    assert.match(orca.sent[0].text, /<plan>\n {4}npm test\n\n1\. Do it\.\n<\/plan>/)
  })

  test('a plan-only run needs the plan', async () => {
    const { id, orca } = await newRun()
    await assert.rejects(review(id, { orca }), /Name the plan file/)
    await assert.rejects(review(id, { orca, plan: join(newFolder(), 'nope.md') }), /There's no file at/)
    await assert.rejects(review(id, { orca, plan: write(newFolder(), 'empty.md', '\n') }), /plan file is empty/)
  })
})

/** Every way that Orca says that somebody stopped a reviewer. */
const STOPS = [{ reply: 'I was reading…', outcome: 'cancellation' }, { outcome: 'cancellation' }, { status: 'unproven', reason: 'removed' }, { status: 'fenced', reason: 'context_replaced' }]
const marksIn = (id) => stopsOf(loadRun(id)).map(({ mark }) => mark)

describe('a reviewer that the user stopped', { concurrency: 8 }, () => {
  test('gets no new review until the user lets it go on, also when the other one blocked', async () => {
    for (const stop of STOPS) {
      for (const reviewers of [1, 2]) {
        const { id, orca, plan, again } = await planRun((text, chat) => (chat.id === 'codex-2' ? block(text) : stop), { reviewers })
        const text = await again()
        assert.match(text, reviewers === 1 ? /^NO VERDICT/ : /^BLOCKED[^]*B1, app\.js:1/, "the other one's block is still there")
        assert.match(text, /PAUSED: it looks like the user stopped Reviewer[^]*Only they can let it go on/)
        assert.doesNotMatch(text, /Next:|on your own/)

        orca.answer = approve
        write(join(plan, '..'), 'plan.md', 'fixed')
        for (const more of [{}, { note: 'The user said yes.' }]) await assert.rejects(again(more), /PAUSED/)
        await assert.rejects(ask(id, 'Are you there?', { orca, to: 'A' }), /PAUSED/)
        assert.equal(orca.sent.length, reviewers, 'nothing new was sent')
        assert.equal(loadRun(id).rounds.length, 1)

        await resume(id, marksIn(id))
        assert.match(await again(), /^APPROVED: .*round 2/)
      }
    }
  })

  test('is noticed when no command was waiting for it', async () => {
    const { id, orca, plan, again } = await planRun(() => ({ working: true }))
    assert.match(await again({ waitSeconds: 0 }), /^STILL WORKING/)
    orca.answer = () => ({ outcome: 'cancellation' })
    write(join(plan, '..'), 'plan.md', 'a newer version')
    await assert.rejects(again(), /PAUSED/)
    await assert.rejects(ask(id, 'Hello?', { orca }), /PAUSED/)
    assert.equal(orca.sent.length, 1)
    assert.equal(loadRun(id).rounds.length, 1)
    await resume(id, marksIn(id))
    orca.answer = approve
    assert.match(await again(), /^APPROVED: .*round 2/)
  })

  test('stays stopped after it was stopped on a message, while the other one can still be asked', async () => {
    const { id, orca, again } = await planRun((text, chat) => (chat.id === 'codex-1' ? { outcome: 'cancellation' } : 'Fine.'), { reviewers: 2 })
    assert.match(await ask(id, 'What do you think?', { orca }), /No answer[^]*Reviewer B \(Codex\), answering you ──\nFine\.\n\nPAUSED: it looks like the user stopped Reviewer A/)
    await assert.rejects(again(), /PAUSED/)
    assert.match(await ask(id, 'And you?', { orca, to: 'B' }), /Fine\./)
    await assert.rejects(ask(id, 'What do you think?', { orca }), /PAUSED/)
    assert.equal(orca.sent.length, 3)
    await resume(id, marksIn(id))
    orca.answer = () => 'I think so.'
    assert.match(await ask(id, 'What do you think?', { orca }), /I think so\./, 'the same command asks again')
  })

  test('only goes on after the stops that the user saw', async () => {
    const { id, orca, again } = await planRun(() => STOPS[0])
    await again()
    const seen = marksIn(id)
    assert.deepEqual((await resume(id, seen)).map(({ letter }) => letter), ['A'])
    assert.deepEqual(await resume(id, seen), [], 'pressing twice does nothing')
    assert.match(await again(), /PAUSED/)
    assert.deepEqual(await resume(id, seen), [])
    await assert.rejects(again(), /PAUSED/)
    assert.equal(orca.sent.length, 2)
  })

  /** A review that nobody waited for until the end. The user stopped it since, and the plan is a newer one. */
  async function stoppedMeanwhile() {
    const made = await planRun(() => ({ working: true }))
    await made.again({ waitSeconds: 0 })
    made.orca.answer = () => ({ outcome: 'cancellation' })
    write(join(made.plan, '..'), 'plan.md', 'a newer version')
    return made
  }
  const failing = (orca, code) => ({ ...orca, wait: async () => { throw Object.assign(new Error('Try later.'), { code }) } })

  test('stays stopped when the first check could not reach Orca', async () => {
    for (const code of ['runtime_access_denied', 'orca_failed', 'runtime_unavailable']) {
      const { orca, again } = await stoppedMeanwhile()
      await assert.rejects(again({ orca: failing(orca, code) }), /Try later/)
      await assert.rejects(again(), /PAUSED/)
      assert.equal(orca.sent.length, 1, code)
    }
  })

  test('stays stopped when the command had no time left for the rest', async () => {
    const { id, orca, plan, again } = await planRun(() => ({ outcome: 'cancellation' }))
    for (let i = 0; i < 2; i++) await again({ waitSeconds: 0 })
    assert.equal(marksIn(id).length, 1, 'known at once')
    // More than an hour later.
    await updateRun(id, (run) => { run.rounds[0].verdicts.A.sentAt -= 61 * 60_000 })
    assert.match(await again({ waitSeconds: 0 }), /didn't finish within 60 minutes[^]*PAUSED/)
    write(join(plan, '..'), 'plan.md', 'a newer version')
    await assert.rejects(again(), /PAUSED/)
    assert.equal(orca.sent.length, 1)
  })

  test('stays stopped when a question took longer than an hour before that', async () => {
    const { id, orca, again } = await planRun(() => ({ working: true }))
    await ask(id, 'Hello', { orca, waitSeconds: 0 })
    await updateRun(id, (run) => { run.asks[0].to.A.sentAt -= 61 * 60_000 })
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /didn't finish within 60 minutes/)
    orca.answer = () => ({ outcome: 'cancellation' })
    await assert.rejects(again(), /PAUSED/)
    assert.equal(orca.sent.length, 1)
  })

  test('stays stopped when Orca later no longer knows about it', async () => {
    const { id, orca, again } = await planRun(() => ({ working: true }))
    await again({ waitSeconds: 0 })
    orca.answer = () => ({ outcome: 'cancellation' })
    await assert.rejects(ask(id, 'Hello?', { orca }), /PAUSED/)
    const forgetful = { ...orca, wait: async () => ({ status: 'unproven', reason: 'receipt_unavailable' }) }
    orca.chats.get('codex-1').entries.push(assistant('I was reading…'))
    await assert.rejects(again({ orca: forgetful }), /PAUSED/, 'no reminder either')
    assert.equal(orca.sent.length, 1)
    assert.equal(marksIn(id).length, 1)
  })

  test('holds back an approval until the user lets it go on', async () => {
    const { id, orca, plan, again } = await planRun(() => ({ working: true }))
    await again({ waitSeconds: 0 })
    write(join(plan, '..'), 'plan.md', 'a newer version')
    // The new review waits behind the first one. The user stops the first, and the second goes on by itself.
    await again({ waitSeconds: 0 })
    orca.answer = (text) => (text.includes('round 1') ? { outcome: 'cancellation' } : approve(text))
    await assert.rejects(again(), /PAUSED/)
    assert.deepEqual([loadRun(id).status, loadRun(id).rounds.at(-1).result], ['running', null])
    await resume(id, marksIn(id))
    assert.match(await again(), /^APPROVED: .*round 2/)
    assert.equal(orca.sent.length, 2, 'the approval was already there')
  })

  test('an older approval does not stand for a newer version that cannot be reviewed yet', async () => {
    const { id, orca, plan, again } = await planRun(approve)
    await again()
    orca.answer = () => ({ outcome: 'cancellation' })
    await ask(id, 'One more thing', { orca })
    await assert.rejects(again(), /PAUSED/, 'also not the same version')
    write(join(plan, '..'), 'plan.md', 'a newer version')
    await assert.rejects(again(), /PAUSED/)
    assert.equal(loadRun(id).status, 'running')
  })

  test('stays stopped when asking about the other one fails right after', async () => {
    const { id, orca, plan, again } = await planRun(() => ({ working: true }), { reviewers: 2 })
    await again({ waitSeconds: 0 })
    write(join(plan, '..'), 'plan.md', 'a newer version')
    const [first] = loadRun(id).sent
    const wait = async (requestId) => {
      if (requestId === first.requestId) return { status: 'done', turn: 'own', outcome: 'cancellation' }
      throw Object.assign(new Error('Try later.'), { code: 'runtime_unavailable' })
    }
    await assert.rejects(again({ orca: { ...orca, wait } }), /Try later/)
    const forgetful = { ...orca, wait: async () => ({ status: 'unproven', reason: 'receipt_unavailable' }) }
    await assert.rejects(again({ orca: forgetful }), /PAUSED/)
    assert.equal(orca.sent.length, 2)
  })

  test('a slow command does not return an approval that has to wait by now', async () => {
    const { id, orca, again } = await planRun(approve)
    const slow = lateBy(orca, 'read', async () => {
      assert.match(await again(), /^APPROVED/)
      orca.answer = () => ({ outcome: 'cancellation' })
      await ask(id, 'One more thing', { orca })
    })
    await assert.rejects(again({ orca: slow }), /PAUSED/)
    await resume(id, marksIn(id))
    assert.match(await again(), /^APPROVED: .*round 1/)
  })

  test('a change while Orca is asked about older messages is noticed, for a new and an old approval', async () => {
    for (const isOld of [false, true]) {
      const { id, orca, plan, again } = await planRun(approve)
      const text = readFileSync(plan, 'utf8')
      if (isOld) await again()
      // An older question that nobody saw the end of.
      await updateRun(id, (run) => { (run.sent ??= []).unshift({ letter: 'A', mark: 'm1-ab12', requestId: 'older' }) })
      let isChecked = false
      const wait = async (requestId, seconds) => {
        if (requestId !== 'older') return orca.wait(requestId, seconds)
        // Not when the message is sent, but in the check before the approval.
        if (!orca.sent.length) return { status: 'timed_out' }
        isChecked = true
        write(join(plan, '..'), 'plan.md', 'changed meanwhile')
        return { status: 'done', turn: 'own', outcome: 'success' }
      }
      const asking = { ...orca, wait }
      assert.match(await again({ orca: asking }), /^OUTDATED: .*The plan changed during the review/)
      assert.ok(isChecked)
      assert.equal(loadRun(id).status, 'running')
      write(join(plan, '..'), 'plan.md', text)
      assert.match(await again(), /^APPROVED/)
    }
  })

  test('an approval waits for a question that is still being answered, and can still be stopped', async () => {
    for (const isOld of [false, true]) {
      for (const outcome of ['success', 'cancellation']) {
        const { id, orca, again } = await planRun((text) => (text.includes('VERDICT') ? approve(text) : { working: true }), { reviewers: 2 })
        if (isOld) await again()
        await ask(id, 'One more thing', { orca, to: 'B', waitSeconds: 0 })
        assert.match(await again({ waitSeconds: 0 }), /^STILL WORKING\. Reviewer B \(Codex\) is still busy with an earlier message/)
        assert.equal(loadRun(id).rounds[0].result, isOld ? 'approved' : null)
        // It ends while the command waits.
        let checks = 0
        const wait = async (requestId, seconds) => {
          if (++checks === 2) orca.answer = () => ({ reply: 'Yes.', outcome })
          return orca.wait(requestId, seconds)
        }
        const result = again({ orca: { ...orca, wait } })
        if (outcome === 'success') assert.match(await result, /^APPROVED: .*round 1/)
        else await assert.rejects(result, /PAUSED/)
        assert.equal(orca.sent.length, 3)
      }
    }
  })

  test('an older approval is over even if Orca cannot be asked about the newer version', async () => {
    const { id, orca, plan, again } = await planRun(approve)
    await again()
    await updateRun(id, (run) => { run.sent.push({ letter: 'A', mark: 'm1-ab12', requestId: 'older' }) })
    write(join(plan, '..'), 'plan.md', 'a newer version')
    await assert.rejects(again({ orca: failing(orca, 'runtime_unavailable') }), /Try later/)
    assert.equal(loadRun(id).status, 'running')
  })

  test('is named while a command still waits for the rest', async () => {
    const { again } = await planRun((text, chat) => (chat.id === 'codex-1' ? { outcome: 'cancellation' } : { working: true }), { reviewers: 2 })
    assert.match(await again({ waitSeconds: 0 }), /^STILL WORKING[^]*It looks like the user stopped Reviewer A[^]*Reviewer B \(Codex\) hasn't finished yet/)
  })

  test('a question that was stopped halfway is asked again afterwards', async () => {
    const { id, orca } = await planRun(() => STOPS[0])
    assert.match(await ask(id, 'Hello', { orca }), /I was reading…[^]*PAUSED/)
    await resume(id, marksIn(id))
    orca.answer = () => 'The whole answer.'
    assert.match(await ask(id, 'Hello', { orca }), /The whole answer\.$/)
    assert.match(await ask(id, 'Hello', { orca }), /same answer/)
    assert.equal(orca.sent.length, 2)
  })

  test('a review from before this was kept also counts, if nobody saw its end', async () => {
    const { id, again } = await stoppedMeanwhile()
    await updateRun(id, (run) => { delete run.sent })
    await assert.rejects(again(), /PAUSED/)
  })

  test('nothing is sent while Orca cannot say how the last message ended', async () => {
    const { orca, plan, again } = await planRun(() => ({ working: true }))
    await again({ waitSeconds: 0 })
    write(join(plan, '..'), 'plan.md', 'a newer version')
    await assert.rejects(again({ orca: failing(orca, 'runtime_unavailable') }), /Try later/)
    assert.equal(orca.sent.length, 1)
  })

  test('is not one whose turn failed by itself, or whose answer is there', async () => {
    for (const answer of [{ reply: 'I was reading…', outcome: 'failure' }, { status: 'refused' }]) {
      const { orca, again } = await planRun(() => answer)
      assert.match(await again(), /^NO VERDICT[^]*First: Reviewer \(Codex\) gave no verdict[^]*Next: if every reviewer can go on/)
      orca.answer = approve
      assert.match(await again(), /^APPROVED/)
    }
    const { again } = await planRun((text) => ({ reply: approve(text), status: 'unproven', reason: 'receipt_unavailable' }))
    assert.doesNotMatch(await again(), /PAUSED/)
  })
})

describe('reviewing a commit', { concurrency: 4 }, () => {
  test('commits stay blocked past the third round, and only the latest one gets approved', async () => {
    const workspace = newProject()
    const { id, orca } = await newRun({ orca: fakeOrca(block), goal: 'pr', workspace })
    for (const number of [1, 2, 3, 4]) {
      const blocked = work(workspace, `export const answer = ${number}\n`)
      assert.match(await review(id, { orca }), new RegExp(`^BLOCKED: commit ${blocked} \\(round ${number}\\)`))
      assert.equal(loadRun(id).status, 'running')
    }
    orca.answer = approve
    const latest = work(workspace)
    const text = await review(id, { orca })
    assert.match(text, new RegExp(`^APPROVED: commit ${latest} \\(round 5\\)[^]*latest commit is still ${latest} `))
    assert.equal(loadRun(id).status, 'approved')
    orca.answer = block
    work(workspace, 'export const answer = 43\n')
    assert.match(await review(id, { orca }), /^BLOCKED: .*round 6/)
    assert.equal(loadRun(id).status, 'running')
  })

  test('the verdict is for the exact pushed commit, and a new one needs a new verdict', async () => {
    const { id, orca, workspace } = await newRun({ goal: 'pr', workspace: newProject(), orca: fakeOrca(approve) })
    const start = git(workspace, 'rev-parse', 'HEAD')
    const first = work(workspace)
    const text = await review(id, { orca })
    assert.match(text, new RegExp(`^APPROVED: commit ${first} [^]*confirm that the PR's latest commit is still ${first}[^]*Don't merge it`))
    assert.match(orca.sent[0].text, new RegExp(`Commit: ${first}\nBranch: feature\nEverything it changes: git diff ${start} ${first}`))

    const second = work(workspace, 'export const answer = 43\n')
    orca.answer = block
    assert.match(await review(id, { orca }), new RegExp(`^BLOCKED: commit ${second} `))
    assert.equal(loadRun(id).status, 'running', 'the old approval is gone')
  })

  test('a commit during the review cancels the approval', async () => {
    const { id, orca, workspace } = await newRun({ goal: 'pr', workspace: newProject() })
    work(workspace)
    orca.answer = (text) => {
      work(workspace, 'export const answer = 44\n')
      return approve(text)
    }
    assert.match(await review(id, { orca }), /^OUTDATED: .*The latest commit changed during the review/)
    orca.answer = (text) => {
      write(workspace, 'app.js', 'half done')
      return approve(text)
    }
    assert.match(await review(id, { orca }), /^OUTDATED: .*Something changed during the review\. These files aren't committed/)
    assert.notEqual(loadRun(id).status, 'approved')
  })

  test('the same commit on another branch, or compared with something else, is another review', async () => {
    const { id, orca, workspace } = await newRun({ goal: 'pr', workspace: newProject(), orca: fakeOrca(approve) })
    const first = work(workspace)
    const second = work(workspace, 'export const answer = 43\n')
    assert.match(await review(id, { orca }), /^APPROVED: .*round 1/)
    // Main gets the first commit, so the branch adds less.
    git(workspace, 'push', '-q', 'origin', `${first}:main`)
    assert.match(await review(id, { orca }), /^APPROVED: .*round 2/)
    assert.match(orca.sent[1].text, new RegExp(`git diff ${first} ${second}`))
    git(workspace, 'switch', '-qc', 'copy')
    git(workspace, 'push', '-qu', 'origin', 'copy')
    assert.match(await review(id, { orca }), /^APPROVED: .*round 3/)
    assert.match(orca.sent[2].text, /^Branch: copy$/m)
  })

  test('losing the network during the last check costs nothing', async () => {
    const { id, orca, workspace } = await newRun({ goal: 'pr', workspace: newProject() })
    work(workspace)
    const url = git(workspace, 'remote', 'get-url', 'origin')
    orca.answer = (text) => {
      git(workspace, 'remote', 'set-url', 'origin', `${url}-gone`)
      return approve(text)
    }
    await assert.rejects(review(id, { orca }), /Couldn't reach origin/)
    git(workspace, 'remote', 'set-url', 'origin', url)
    assert.match(await review(id, { orca }), /^APPROVED: .*round 1/)
    assert.equal(orca.sent.length, 1)
  })

  test('without a remote, the approved branch is the result', async () => {
    const { id, orca, workspace } = await newRun({ goal: 'pr', workspace: newProject({ remote: false }), orca: fakeOrca(approve) })
    work(workspace)
    // A link from an earlier round doesn't outlive a round that finds none.
    await updateRun(id, (run) => void (run.pullRequests = { '': 'https://example.com/pull/1' }))
    assert.match(await review(id, { orca }), /^APPROVED[^]*tell the user the branch is ready\. Don't merge it\.$/)
    assert.deepEqual(loadRun(id).pullRequests, { '': null })
  })

  test("the user's own uncommitted files are named to the reviewer", async () => {
    const workspace = newProject()
    write(workspace, 'notes.txt', 'mine')
    const { id, orca } = await newRun({ goal: 'pr', workspace, orca: fakeOrca(approve) })
    work(workspace)
    assert.match(await review(id, { orca }), /^APPROVED/)
    assert.match(orca.sent[0].text, /the user's own uncommitted files from before: notes\.txt/)
  })

  test('asking and reviewing share a run without losing anything', async () => {
    const { id, orca, plan, again } = await planRun((text) => (text.includes('Review request') ? approve(text) : 'Noted.'), { reviewers: 2 })
    await Promise.all([again(), ask(id, 'One', { orca }), ask(id, 'Two', { orca }), ask(id, 'Three', { orca, to: 'A' })])
    const run = loadRun(id)
    assert.equal(run.status, 'approved')
    assert.equal(run.asks.length, 3)
    assert.ok(run.asks.every((item) => Object.values(item.to).every(({ reply }) => reply === 'Noted.')))
    rmSync(plan)
  })
})

describe('reviewing several repositories', { concurrency: 4 }, () => {
  /** A run in a folder with these projects, and a way to review some of them. */
  async function folderRun(projects, answer = approve) {
    const workspace = folderWith(projects)
    const { id, orca } = await newRun({ goal: 'pr', workspace, orca: fakeOrca(answer) })
    return { id, orca, workspace, at: (repo) => join(workspace, repo), check: (...repos) => review(id, { orca, repos }) }
  }

  test('one approval covers the exact commits in all of them, with and without a remote', async () => {
    const { id, orca, at, check } = await folderRun({ 'my api': newProject(), site: newProject({ remote: false }), docs: newProject() })
    const start = git(at('site'), 'rev-parse', 'HEAD')
    const [api, site] = [work(at('my api')), work(at('site'))]
    const text = await check('site', './my api/', at('site'))
    assert.match(text, new RegExp(`^APPROVED: commits ${api} in my api, ${site} in site \\(round 1\\)[^]*latest commit is still ${api} `))
    const [{ text: asked }] = orca.sent
    assert.match(asked, new RegExp(`Repository: ${at('site').replaceAll('\\', '/')}\nCommit: ${site}\nBranch: feature\nEverything it changes: git -C "[^"]*/site" diff ${start} ${site}\n`))
    assert.match(asked, /^2 repositories, reviewed together\. Fingerprint of all of them: ([0-9a-f]{16})$[^]*^VERDICT: APPROVE r1-\w+ \1$/m)
    assert.doesNotMatch(asked, /not in this review/)

    assert.match(await check('my api', 'site'), /Nothing has changed since this verdict/, 'in any order')
    work(at('site'), 'export const answer = 43\n')
    orca.answer = block
    assert.match(await check('my api', 'site'), /^BLOCKED: .*round 2/)
    assert.equal(loadRun(id).status, 'running', 'the old approval is gone')
  })

  test('a commit in any of them during the review cancels the approval', async () => {
    const { orca, at, check } = await folderRun({ api: newProject({ remote: false }), site: newProject({ remote: false }) })
    work(at('api'))
    work(at('site'))
    orca.answer = (text) => {
      work(at('site'), 'export const answer = 44\n')
      return approve(text)
    }
    assert.match(await check('api', 'site'), /^OUTDATED: .*The latest commit changed during the review/)
    orca.answer = (text) => {
      write(at('api'), 'app.js', 'half done')
      return approve(text)
    }
    assert.match(await check('api', 'site'), /^OUTDATED: .*In api: These files aren't committed/)
  })

  test('the same commit in another copy is another review', async () => {
    const project = newProject({ remote: false })
    const copy = newFolder()
    cpSync(project, copy, { recursive: true })
    const { orca, at, check } = await folderRun({ one: project, two: copy })
    work(at('one'))
    rmSync(at('two'), { recursive: true })
    cpSync(at('one'), at('two'), { recursive: true })
    assert.match(await check('one'), /^APPROVED: commit \w+ in one \(round 1\)/)
    assert.match(await check('two'), /^APPROVED: commit \w+ in two \(round 2\)[^]*the branch is ready/)
    assert.equal(orca.sent.length, 2)
  })

  test('the lead has to name them, and the reviewers hear about any other that changed', async () => {
    const { orca, at, check } = await folderRun({ api: newProject({ remote: false }), site: newProject({ remote: false }), docs: newProject({ remote: false }) })
    await assert.rejects(check(), /Name every one you changed, in one command: review \S+ <repo folder>\.\.\.\nNone of them has changed/)
    work(at('api'))
    write(at('docs'), 'notes.txt', 'mine')
    await assert.rejects(check(), /Different from when the task started: api, docs$/)
    for (const wrong of ['apu', '..', '.', '../api', 'api/src']) await assert.rejects(check('api', wrong), /There's no repository ".*There are: api, docs, site$/s)
    await assert.rejects(check('api', 'site'), /^Problem: In site: You're on main\. Move your work to its own branch/)
    assert.equal(orca.sent.length, 0)
    assert.match(await check('api'), /^APPROVED/)
    assert.match(orca.sent[0].text, /but not in this review: docs\. That can be the user's own work/)
  })

  test('a repository that the task creates can be reviewed too', async () => {
    const { orca, at, workspace, check } = await folderRun({ api: newProject({ remote: false }) })
    cpSync(at('api'), join(workspace, 'new'), { recursive: true })
    assert.match(await check('new'), /^APPROVED: commit \w+ in new /)
    assert.match(orca.sent[0].text, /diff 4b825dc642cb6eb9a060e54bf8d69288fbee4904 /)
  })

  test('one that Git could not read at the start is not taken for a new one', async () => {
    const workspace = folderWith({ api: newProject({ remote: false }), site: newProject({ remote: false }) })
    const config = readFileSync(join(workspace, 'site', '.git', 'config'), 'utf8')
    write(workspace, 'site/.git/config', '[broken')
    const { id, orca } = await newRun({ goal: 'pr', workspace, orca: fakeOrca(approve) })
    write(workspace, 'site/.git/config', config)
    await assert.rejects(review(id, { orca, repos: ['site'] }), /In site: Git couldn't read this repository when the task started/)
    work(join(workspace, 'site'))
    await assert.rejects(review(id, { orca, repos: ['site'] }), /In site: Git couldn't read this repository when the task started/)
    work(join(workspace, 'api'))
    assert.match(await review(id, { orca, repos: ['api'] }), /^APPROVED/)
    assert.match(orca.sent[0].text, /not in this review: site\./)
  })

  test('losing the network for one of them costs nothing either', async () => {
    const { orca, at, check } = await folderRun({ api: newProject() })
    work(at('api'))
    const url = git(at('api'), 'remote', 'get-url', 'origin')
    orca.answer = (text) => {
      git(at('api'), 'remote', 'set-url', 'origin', `${url}-gone`)
      return approve(text)
    }
    await assert.rejects(check('api'), /In api: Couldn't reach origin/)
    git(at('api'), 'remote', 'set-url', 'origin', url)
    assert.match(await check('api'), /^APPROVED: .*round 1/)
    assert.equal(orca.sent.length, 1)
  })

  test('without its remote, a commit that had one is no longer what was approved', async () => {
    const { orca, at, check } = await folderRun({ api: newProject() })
    work(at('api'))
    orca.answer = (text) => {
      git(at('api'), 'remote', 'remove', 'origin')
      return approve(text)
    }
    assert.match(await check('api'), /^OUTDATED: /)
  })

  test('a round from version 1.1 is still the same review', async () => {
    const { id, orca, workspace } = await newRun({ goal: 'pr', workspace: newProject(), orca: fakeOrca(approve) })
    work(workspace)
    assert.match(await review(id, { orca }), /^APPROVED/)
    await updateRun(id, (run) => {
      const [{ commits: [{ branch, base }], ...round }] = run.rounds
      run.rounds = [{ ...round, branch, base }]
      delete run.pullRequests
      run.pullRequest = null
    })
    assert.match(await review(id, { orca }), /^APPROVED: commit \w+ \(round 1\)[^]*Nothing has changed[^]*PR's latest commit is still/)
    assert.equal(orca.sent.length, 1)
  })
})

// These come last because the stand-in for GitHub's command line is for the whole process.
describe('reviewing a pull request', () => {
  before(fakeGitHub)

  test('a run that knows its pull request never goes on without it', async () => {
    const { folder, release, has } = projectOnGitHub()
    has({})
    const { id, orca } = await newRun({ goal: 'pr', workspace: folder })
    const loseAccess = () => write(folder, '.git/gh-fails', "GraphQL: Could not resolve to a Repository with the name 'a/b'. (repository)")
    const getItBack = () => rmSync(join(folder, '.git', 'gh-fails'))
    orca.answer = (text) => {
      loseAccess()
      return block(text)
    }
    await assert.rejects(review(id, { orca }), /Couldn't ask GitHub about the pull request\. Try again/)
    getItBack()
    assert.match(await review(id, { orca }), /^BLOCKED: .*round 1/)
    loseAccess()
    await assert.rejects(review(id, { orca }), /Couldn't ask GitHub about the pull request\. Try again/)
    assert.equal(orca.sent.length, 1)
    assert.match(orca.sent[0].text, new RegExp(`git diff ${release} `))
  })

  test('each repository in a folder has its own', async () => {
    const [one, two] = [projectOnGitHub(), projectOnGitHub()]
    one.has({})
    two.has({ url: `${two.link}2` })
    const workspace = folderWith({ api: one.folder, site: two.folder })
    const { id, orca } = await newRun({ goal: 'pr', workspace, orca: fakeOrca(approve) })
    const text = await review(id, { orca, repos: ['api', 'site'] })
    assert.match(text, /^APPROVED: commits [^]*for each PR, confirm that its latest commit is still the one above/)
    assert.deepEqual(loadRun(id).pullRequests, { api: one.link, site: `${two.link}2` })
    assert.match(orca.sent[0].text, new RegExp(`/api" diff ${one.release} [^]*/site" diff ${two.release} `))

    // Leaving one out for a round is no reason to forget its pull request, and what it's compared with.
    assert.match(await review(id, { orca, repos: ['site'] }), /^APPROVED: .*round 2/)
    assert.equal(loadRun(id).pullRequests.api, one.link)
    write(workspace, 'api/.git/gh-fails', "GraphQL: Could not resolve to a Repository with the name 'a/b'. (repository)")
    await assert.rejects(review(id, { orca, repos: ['api', 'site'] }), /In api: Couldn't ask GitHub about the pull request\. Try again/)
  })

  test('its link is always the one that is open now', async () => {
    const { folder, link, has } = projectOnGitHub()
    has()
    const { id, orca } = await newRun({ goal: 'pr', workspace: folder })
    orca.answer = (text) => {
      has({ baseRefName: 'main' })
      return approve(text)
    }
    assert.match(await review(id, { orca }), /^APPROVED/)
    assert.deepEqual(loadRun(id).pullRequests, { '': link }, 'opened during the review')

    has({ baseRefName: 'main', url: `${link}2` })
    assert.match(await review(id, { orca }), /^APPROVED: .*round 1[^]*Nothing has changed/)
    assert.deepEqual(loadRun(id).pullRequests, { '': `${link}2` }, 'opened again')

    orca.answer = (text) => {
      write(folder, 'app.js', 'half done')
      return approve(text)
    }
    assert.match(await review(id, { orca, note: 'Once more.' }), /^OUTDATED: .*These files aren't committed/)
    assert.deepEqual(loadRun(id).pullRequests, { '': `${link}2` }, "still there when the last look can't tell")
  })
})
