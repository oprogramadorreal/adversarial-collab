import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, test } from 'node:test'
import { assistant, fakeOrca, lateBy, newRun, tools, user, withAntigravity } from './helpers.mjs'
import { ask } from '../src/ask.mjs'

const working = () => ({ working: true })

describe('asking a reviewer', { concurrency: 8 }, () => {
  test("the first answer comes with the reviewer's own earlier take, later ones don't", async () => {
    const { id, orca } = await newRun({ orca: fakeOrca((text) => `I read: ${text.split('\n').at(-1)}`) })
    const first = await ask(id, 'Here is my approach', { orca })
    assert.match(first, /own take before seeing yours ──\ncodex-1: my own take\.\n\n── Reviewer \(Codex\), answering you ──\nI read: Here is my approach$/)
    assert.equal(await ask(id, 'And now?', { orca }), '── Reviewer (Codex), answering you ──\nI read: And now?')
  })

  test('both reviewers answer, or only the chosen one', async () => {
    const { id, orca } = await newRun({ reviewers: 2 })
    const both = await ask(id, 'Both of you', { orca })
    assert.match(both, /Reviewer A \(Codex\), answering you[^]*Reviewer B \(Codex\), answering you/)
    const one = await ask(id, 'Only B', { orca, to: 'b' })
    assert.doesNotMatch(one, /Reviewer A/)
    assert.deepEqual(orca.sent.map((message) => message.id), ['codex-1', 'codex-2', 'codex-2'])
    await assert.rejects(ask(id, 'x', { orca, to: 'C' }), /no reviewer C, only A and B/)
  })

  test('two different agents each get the message as their own agent needs it', async () => {
    const { id, orca } = await newRun({ orca: withAntigravity(), reviewers: ['antigravity', 'codex'] })
    assert.match(await ask(id, 'Is /goal safe?', { orca }), /Reviewer A \(Antigravity\), answering you[^]*Reviewer B \(Codex\), answering you/)
    assert.deepEqual(orca.sent.map(({ id, agent }) => [id, agent]), [['antigravity-1', 'antigravity'], ['codex-2', 'codex']])
    assert.match(await ask(id, 'And you?', { orca, to: 'A' }), /^── Reviewer A \(Antigravity\), answering you ──\nFine\.$/)
  })

  test('repeating the command resumes, and never sends twice', async () => {
    const { id, orca } = await newRun({ orca: fakeOrca(working) })
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /STILL WORKING[^]*Reviewer \(Codex\) hasn't finished yet/)
    orca.answer = () => 'Done now.'
    assert.match(await ask(id, 'Hello', { orca }), /Done now\./)
    assert.match(await ask(id, 'Hello', { orca }), /same answer[^]*Done now\./)
    assert.equal(orca.sent.length, 1)
  })

  test('a command that died while sending can be repeated safely', async () => {
    for (const crash of ['before', 'after']) {
      const { id, orca } = await newRun()
      orca.crash = crash
      await assert.rejects(ask(id, 'Hello', { orca }), new RegExp(`died ${crash} sending`))
      assert.match(await ask(id, 'Hello', { orca }), /Fine\./)
      assert.equal(orca.sent.length, 1, crash)
    }
  })

  test('a message that may have arrived is not sent again on its own', async () => {
    const { id, orca } = await newRun()
    orca.crash = 'after'
    await assert.rejects(ask(id, 'Hello', { orca }), /died after sending/)
    // The chat went on for so long that the message is no longer among its newest entries.
    orca.chats.get('codex-1').entries.push(...tools(150))
    assert.match(await ask(id, 'Hello', { orca }), /No answer\. [^]*can't tell if it got the message[^]*run the same command to ask again/)
    assert.equal(orca.sent.length, 1)
    assert.match(await ask(id, 'Hello', { orca }), /Fine\./)
    assert.equal(orca.sent.length, 2)
  })

  test('waiting for one reviewer does not send anything again to the other', async () => {
    const { id, orca } = await newRun({ reviewers: 2, orca: fakeOrca((_, chat) => (chat.id === 'codex-1' ? 'Yes.' : { working: true })) })
    orca.crash = 'after'
    await assert.rejects(ask(id, 'Hello', { orca }), /died after sending/)
    orca.chats.get('codex-1').entries.push(...tools(150))
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /^STILL WORKING[^]*Reviewer A \(Codex\) is done[^]*Reviewer B \(Codex\) hasn't finished/)
    orca.answer = () => 'No.'
    assert.match(await ask(id, 'Hello', { orca }), /Reviewer A [^]*can't tell if it got the message[^]*Reviewer B [^]*No\./)
    assert.deepEqual(orca.sent.map((message) => message.id), ['codex-1', 'codex-2'])
    // Now the lead knows, so asking again is its decision.
    await ask(id, 'Hello', { orca })
    assert.deepEqual(orca.sent.map((message) => message.id), ['codex-1', 'codex-2', 'codex-1'])
  })

  test('a slow command cannot erase an answer to the same message', async () => {
    const { id, orca } = await newRun()
    const slow = lateBy(orca, 'wait', async () => {
      await ask(id, 'Hello', { orca })
      return { status: 'fenced', reason: 'context_replaced' }
    })
    await ask(id, 'Hello', { orca: slow })
    assert.match(await ask(id, 'Hello', { orca }), /same answer[^]*Fine\.$/)
    assert.equal(orca.sent.length, 1)
  })

  test('a slow command cannot erase a newer answer', async () => {
    const { id, orca } = await newRun({ orca: fakeOrca(() => ({ outcome: 'failure' })) })
    const slow = lateBy(orca, 'wait', async () => {
      await ask(id, 'Hello', { orca })
      orca.answer = () => 'Back again.'
      await ask(id, 'Hello', { orca })
      return { status: 'refused', message: 'This is about the first message.' }
    })
    await ask(id, 'Hello', { orca: slow })
    assert.match(await ask(id, 'Hello', { orca }), /same answer[^]*Back again\.$/)
    assert.equal(orca.sent.length, 2)
  })

  test('says when the reviewer waits for the user', async () => {
    const { id, orca } = await newRun({ orca: fakeOrca(() => ({ blockedOn: 'permission' })) })
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /waiting for the user to approve something in its tab\. Tell them/)
    orca.answer = () => ({ blockedOn: 'question' })
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /answer a question in its tab\. Tell them/)
  })

  test('a turn that ends without an answer is not agreement, and can be asked again', async () => {
    const { id, orca } = await newRun({ orca: fakeOrca(() => ({ outcome: 'failure' })) })
    assert.match(await ask(id, 'Hello', { orca }), /No answer\. Its turn ended without a reply \(failure\)\. Silence is not agreement/)
    orca.answer = () => 'Back again.'
    assert.match(await ask(id, 'Hello', { orca }), /Back again\./)
    assert.equal(orca.sent.length, 2)
  })

  test('a chat that lost the message says so at once', async () => {
    for (const [result, text] of [
      [{ status: 'fenced', reason: 'context_replaced' }, /chat was cleared/],
      [{ status: 'unproven', reason: 'removed' }, /deleted from its tab/],
      [{ status: 'refused', reason: 'send_refused', message: 'Out of credits.' }, /No answer\. Out of credits\./]
    ]) {
      const { id, orca } = await newRun({ orca: fakeOrca(() => result) })
      assert.match(await ask(id, 'Hello', { orca }), text)
    }
  })

  test("when Orca can't tell if the turn ended, the chat decides", async () => {
    const { id, orca } = await newRun({ orca: fakeOrca(() => ({ status: 'unproven', reason: 'receipt_unavailable' })) })
    orca.chats.get('codex-1').state = 'working'
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /STILL WORKING/)
    orca.answer = () => ({ status: 'unproven', reason: 'receipt_unavailable', reply: 'Found it.' })
    orca.chats.get('codex-1').state = 'done'
    assert.match(await ask(id, 'Hello', { orca, waitSeconds: 0 }), /Found it\./)
  })

  test('the answer is the one to this message, even in a busy chat', async () => {
    const { id, orca } = await newRun({ orca: fakeOrca(() => 'The answer.') })
    const { entries } = orca.chats.get('codex-1')
    orca.answer = () => {
      entries.push(user('Something the user typed later'), assistant('Reply to the user'))
      return 'The answer.'
    }
    assert.match(await ask(id, 'Hello', { orca }), /answering you ──\nThe answer\.$/)

    // A long turn: the question is no longer among the newest entries.
    orca.answer = () => {
      entries.push(...tools(150), assistant('After a long search: yes.'))
      return { outcome: 'success' }
    }
    assert.match(await ask(id, 'A long one', { orca }), /After a long search: yes\.\n\n\[[^\]]*check that it answers you\.\]$/)
    // It's certain when the command sees that turn end.
    const slow = lateBy(orca, 'wait', async () => ({ status: 'timed_out', stage: 'turn_running' }))
    assert.match(await ask(id, 'Another long one', { orca: slow }), /After a long search: yes\.$/)
  })

  test('a long message travels as a file', async () => {
    const { id, orca } = await newRun()
    const message = 'Look at this. '.repeat(3000).trim()
    await ask(id, message, { orca })
    assert.ok(orca.sent[0].text.length < 1000)
    assert.ok(readFileSync(orca.sent[0].text.split('\n').at(-1), 'utf8').endsWith(message))
  })

  test('an empty message is refused', async () => {
    const { id, orca } = await newRun()
    await assert.rejects(ask(id, ' \n', { orca }), /message is empty/)
  })
})
