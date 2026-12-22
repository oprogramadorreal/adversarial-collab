import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import './helpers.mjs'
import { createRun, listRuns, loadRun, newRunId, runFolder, updateRun } from '../src/store.mjs'

const newRun = (more) => createRun({ id: newRunId('Test'), createdAt: Date.now(), count: 0, ...more })

test('run names are easy to type', () => {
  assert.match(newRunId('Add a CSV export to the reports page'), /^add-a-csv-export-to-the-[0-9a-f]{4}$/)
  assert.match(newRunId('Correção: não é ação'), /^correcao-nao-e-acao-[0-9a-f]{4}$/)
  assert.match(newRunId('日本語'), /^run-[0-9a-f]{4}$/)
})

test('changes made at the same time are all kept', async () => {
  const { id } = newRun()
  await Promise.all(
    Array.from({ length: 12 }, () =>
      updateRun(id, async (run) => {
        const { count } = run
        await sleep(2)
        run.count = count + 1
      })
    )
  )
  assert.equal(loadRun(id).count, 12)
  assert.ok(!existsSync(join(runFolder(id), 'lock')))
})

test('a failed change is undone, except what was saved on the way', async () => {
  const { id } = newRun()
  const attempt = updateRun(id, (run, save) => {
    run.count = 1
    save()
    run.count = 2
    throw new Error('no')
  })
  await assert.rejects(attempt, /no/)
  assert.equal(loadRun(id).count, 1)
  await updateRun(id, (run) => void (run.count = 5))
  assert.equal(loadRun(id).count, 5, 'the lock was released')
})

test('the lock of a command that was killed is taken over', async () => {
  const { id } = newRun()
  const dead = spawn(process.execPath, ['-e', ''])
  await new Promise((resolve) => dead.on('exit', resolve))
  writeFileSync(join(runFolder(id), 'lock'), JSON.stringify({ pid: dead.pid, at: Date.now() }))
  await updateRun(id, (run) => void (run.count = 1))
  assert.equal(loadRun(id).count, 1)
})

test('a command that slept through a takeover cannot erase what came after it', async (t) => {
  const { id } = newRun()
  const late = updateRun(id, async (run) => {
    // The computer sleeps here, and another command is the first to go on.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60_000 })
    await updateRun(id, (other) => void (other.count = 7))
    run.count = 1
  })
  await assert.rejects(late, /took over this run[^]*same command again/)
  assert.equal(loadRun(id).count, 7)
  await updateRun(id, (run) => void run.count++)
  assert.equal(loadRun(id).count, 8, 'the lock was released')
})

test('unknown and unsafe run names are explained', () => {
  assert.throws(() => loadRun('nope-1234'), /There's no run called "nope-1234"/)
  assert.throws(() => loadRun('../../secret'), /isn't a run name/)
  assert.throws(() => loadRun(undefined), /isn't a run name/)
})

test('runs are listed newest first, and a broken one is skipped', () => {
  const old = newRun({ createdAt: 1 })
  const recent = newRun({ createdAt: Date.now() + 1000 })
  const broken = newRun()
  writeFileSync(join(runFolder(broken.id), 'run.json'), '{')
  const ids = listRuns().map((run) => run.id)
  assert.equal(ids[0], recent.id)
  assert.equal(ids.at(-1), old.id)
  assert.ok(!ids.includes(broken.id))
})
