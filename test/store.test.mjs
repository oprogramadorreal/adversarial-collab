import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { newFolder } from './helpers.mjs'
import { allRuns, createRun, dataFolder, listRuns, loadRun, lockWorkspace, replaceFile, runFolder, updateRun } from '../src/store.mjs'

const newRun = (more) => createRun({ title: 'Test', createdAt: Date.now(), count: 0, ...more })

test('run names are easy to type', () => {
  const nameFor = (title) => newRun({ title }).id
  assert.match(nameFor('Add a CSV export to the reports page'), /^add-a-csv-export-to-the-[0-9a-f]{4}$/)
  assert.match(nameFor('Correção: não é ação'), /^correcao-nao-e-acao-[0-9a-f]{4}$/)
  assert.match(nameFor('日本語'), /^run-[0-9a-f]{4}$/)
})

test('a new run never replaces another one', (t) => {
  const random = ['ab12', 'ab12', 'cd34']
  t.mock.method(crypto, 'randomBytes', () => Buffer.from(random.shift(), 'hex'))
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  assert.equal(newRun({ title: 'Same', count: 1 }).id, 'same-ab12')
  assert.equal(newRun({ title: 'Same', count: 2 }).id, 'same-cd34')
  assert.equal(loadRun('same-ab12').count, 1)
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

test('a command keeps its lock however long it takes, even if the computer sleeps', async (t) => {
  const { id } = newRun()
  let other
  await updateRun(id, async (run) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60 * 60_000 })
    other = updateRun(id, (later) => void later.count++)
    await sleep(400)
    run.count = 5
  })
  await other
  assert.equal(loadRun(id).count, 6)
})

test('a command without its lock cannot save', async () => {
  const { id } = newRun()
  const change = updateRun(id, (run) => {
    run.count = 1
    // The message about a busy run says how to remove a lock that nobody owns. This one had an owner.
    writeFileSync(join(runFolder(id), 'lock'), '{}')
  })
  await assert.rejects(change, /took over this run[^]*same command again/)
  assert.equal(loadRun(id).count, 0)
})

test('a file that cannot be replaced leaves nothing behind', (t) => {
  const folder = newFolder()
  // A folder that isn't empty is in the way.
  mkdirSync(join(folder, 'notes.md', 'inside'), { recursive: true })
  assert.throws(() => replaceFile(join(folder, 'notes.md'), 'new'))
  // Not even when it could only be written halfway.
  t.mock.method(fs, 'writeFileSync', (file) => {
    fs.closeSync(fs.openSync(file, 'w'))
    throw new Error('The disk is full.')
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  assert.throws(() => replaceFile(join(folder, 'other.md'), 'new'), /disk is full/)
  assert.deepEqual(readdirSync(folder), ['notes.md'])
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

test('a workspace is only changed by one at a time, however its path is written', async () => {
  const folder = newFolder()
  const events = []
  const change = (name, path) => lockWorkspace(path, async () => {
    events.push(`${name} in`)
    await sleep(60)
    events.push(`${name} out`)
  })
  await Promise.all([change('one', folder), change('two', join(folder, '.')), change('three', process.platform === 'win32' ? folder.toUpperCase() : folder)])
  assert.deepEqual(events.map((event) => event.split(' ')[1]), ['in', 'out', 'in', 'out', 'in', 'out'])
  await assert.rejects(lockWorkspace(folder, async () => Promise.reject(new Error('no'))), /no/)
  assert.equal(await lockWorkspace(folder, async () => 'free again'), 'free again')
})

test('only one of many takes over the lock of a workspace whose process is gone', async () => {
  const folder = newFolder()
  await lockWorkspace(folder, async () => {})
  // As a worker leaves it that Orca stopped in the middle.
  const locks = join(dataFolder(), 'workspaces')
  let lock
  await lockWorkspace(folder, async () => void (lock = readdirSync(locks).find((file) => readFileSync(join(locks, file), 'utf8').includes(`"pid":${process.pid}`))))
  writeFileSync(join(locks, lock), JSON.stringify({ pid: 2 ** 30, key: 'gone' }))
  let inside = 0
  let most = 0
  await Promise.all(Array.from({ length: 8 }, () => lockWorkspace(folder, async () => {
    most = Math.max(most, ++inside)
    await sleep(10)
    inside--
  })))
  assert.equal(most, 1)
})

test('what waits in a queue or was replaced is no task that has started', () => {
  const add = (title, more) => createRun({ title, createdAt: 1, workspace: 'queue-test', ...more }).id
  const [queued, cancelled, replaced, started] = [add('Q', { status: 'queued' }), add('C', { status: 'cancelled' }), add('R', { status: 'failed', replacedBy: 'x' }), add('S', { status: 'running', startedAt: 5 })]
  const here = (runs) => runs.filter(({ workspace }) => workspace === 'queue-test').map(({ id }) => id)
  assert.deepEqual(here(listRuns()), [started])
  assert.deepEqual(new Set(here(allRuns())), new Set([queued, cancelled, replaced, started]))
  assert.equal(here(allRuns())[0], started, 'by when it started')
})
