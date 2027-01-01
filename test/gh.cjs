// Answers like GitHub's command line about the pull requests of a `newHub` in queue-helpers.mjs. Node loads it before it
// looks at its own arguments, so `node pr view …` works like `gh pr view …`.
const { execFileSync } = require('node:child_process')
const { appendFileSync, existsSync, readFileSync, writeFileSync, writeSync } = require('node:fs')
const { basename } = require('node:path')

if (process.argv[1] && existsSync('.git/hub')) {
  const [command, ...args] = [basename(process.argv[1]), ...process.argv.slice(2)]
  const bare = readFileSync('.git/hub', 'utf8')
  const file = `${bare}/hub.json`
  const hub = JSON.parse(readFileSync(file, 'utf8'))
  const save = () => writeFileSync(file, JSON.stringify(hub))
  appendFileSync(`${bare}/calls.txt`, `${[command, ...args].join(' ')}\n`)
  const git = (...rest) => execFileSync('git', ['-C', bare, ...rest], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const say = (text) => {
    writeSync(1, typeof text === 'string' ? text : JSON.stringify(text))
    process.exit(0)
  }
  const fail = (text, said = '') => {
    if (said) writeSync(1, said)
    writeSync(2, text)
    process.exit(1)
  }
  const after = (flag) => args[args.indexOf(flag) + 1]
  const has = (flag) => args.includes(flag)
  const [owner, name] = bare.split('/').slice(-2)
  const shown = ({ checks, head, base, into, baseBefore, ...pull }) => ({
    mergeStateStatus: 'CLEAN', mergeCommit: null, isCrossRepository: Boolean(into), headRefOid: pull.state === 'OPEN' ? git('rev-parse', `refs/heads/${head}`) : pull.headRefOid,
    headRepository: { name }, headRepositoryOwner: { login: owner }, ...pull, headRefName: head, baseRefName: base
  })
  const pull = hub.pulls.find(({ url }) => args.includes(url))
  const others = [...new Set(hub.pulls.flatMap(({ into }) => into ?? []))]

  if (hub.trouble) fail(hub.trouble)
  if (command === 'auth' && args[0] === 'status') say((hub.servers ?? ['github.com']).map((server) => `${server}\n  ✓ Logged in to ${server} account somebody (keyring)\n  - Active account: true\n`).join('\n'))
  if (command === 'pr' && args[0] === 'list') {
    // A pull request can go `into` another repository. Without --repo, gh looks in the one that was `chosen`.
    const mine = `${owner}/${name}`
    const named = has('--repo') ? after('--repo').split('/').slice(-2).join('/') : (hub.chosen ?? mine)
    const wanted = hub.renamed?.[named] ?? named
    const isIn = ({ into = mine }) => into.toLowerCase() === wanted.toLowerCase()
    const isMine = wanted.toLowerCase() === mine.toLowerCase()
    if (isMine ? has('--repo') && hub.isHidden : !hub.pulls.some(isIn) || hub.hides === wanted) fail(`GraphQL: Could not resolve to a Repository with the name '${wanted}'. (repository)`)
    const found = hub.pulls.filter(isIn).filter(({ head, base, state }) => (!has('--head') || after('--head') === head) && (!has('--base') || after('--base') === base) && ['all', state.toLowerCase()].includes(after('--state')))
    say(found.map(shown).reverse())
  }
  if (command === 'pr' && args[0] === 'view') say(shown(pull))
  if (command === 'pr' && args[0] === 'checks') {
    if (!pull.checks.length) fail(`no checks reported on the '${pull.head}' branch`)
    if (pull.checks.some(({ bucket }) => bucket !== 'pass')) fail('', JSON.stringify(pull.checks))
    say(pull.checks)
  }
  if (command === 'pr' && args[0] === 'merge') {
    hub.asked.push(args.slice(1).filter((arg) => arg !== pull.url))
    save()
    if (hub.refuses) fail(hub.refuses)
    if (hub.isQueue) say('')
    const head = git('rev-parse', `refs/heads/${pull.head}`)
    if (has('--match-head-commit') && after('--match-head-commit') !== head) fail('Head branch was modified. Review and try the merge again.')
    const base = git('rev-parse', `refs/heads/${pull.base}`)
    const tree = git('merge-tree', '--write-tree', base, head).split('\n')[0]
    const parents = (has('--squash') ? [base] : [base, head]).flatMap((id) => ['-p', id])
    const oid = git('-c', 'user.name=GitHub', '-c', 'user.email=github@example.com', 'commit-tree', tree, ...parents, '-m', `Merge #${pull.number}`)
    git('update-ref', `refs/heads/${pull.base}`, oid)
    Object.assign(pull, { state: 'MERGED', headRefOid: head, baseBefore: base, mergeCommit: { oid } })
    if (hub.deletesBranches) git('update-ref', '-d', `refs/heads/${pull.head}`)
    save()
    say('')
  }
  if (command === 'repo') {
    const other = others.find((one) => args[1].endsWith(`/${one}`))
    if (other) say({ id: `id of ${other}`, defaultBranchRef: { name: hub.theirMain ?? 'main' }, viewerDefaultMergeMethod: hub.method })
    if (!args[1].endsWith(`/${owner}/${name}`)) fail(`GraphQL: Could not resolve to a Repository with the name '${args[1]}'.`)
    say({ id: `id of ${name}`, defaultBranchRef: { name: git('symbolic-ref', '--short', 'HEAD') }, viewerDefaultMergeMethod: hub.method })
  }
  const start = args.find((arg) => arg.startsWith(`repos/${owner}/${name}/git/matching-refs/heads/`))?.split('/matching-refs/')[1]
  if (command === 'api' && start) {
    const refs = git('for-each-ref', '--format=%(refname) %(objectname)').split('\n').map((line) => line.split(' '))
    say(refs.filter(([ref]) => ref.startsWith(`refs/${decodeURIComponent(start)}`)).map(([ref, sha]) => ({ ref, object: { sha } })))
  }
  if (command === 'api' && args[0] === 'graphql') {
    const { id, name: ref, from, to } = Object.fromEntries(args.filter((arg) => /^\w+=/.test(arg)).map((arg) => [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]))
    if (id !== `id of ${name}` || !/^0+$/.test(to)) fail('gh: Something else was asked for')
    // Somebody pushes in the last moment.
    if (hub.pushedMeanwhile) git('update-ref', ref, hub.pushedMeanwhile)
    // Or brings the branch back here.
    if (hub.madeMeanwhile) execFileSync('git', ['branch', hub.madeMeanwhile, from])
    if (git('rev-parse', ref) !== from) fail('gh: Reference cannot be updated, because it is not at the expected commit')
    git('update-ref', '-d', ref, from)
    say({ data: { updateRefs: { clientMutationId: null } } })
  }
  const made = args.find((arg) => arg.startsWith(`repos/${owner}/${name}/activity?`))
  if (command === 'api' && made) {
    const query = new URLSearchParams(made.split('?')[1])
    if (query.get('activity_type') !== 'branch_creation' || !has('--include')) fail('gh: Something else was asked for')
    const seconds = hub.isForgetful ? null : /@\{(\d+)\}$/.exec(git('log', '--walk-reflogs', '--date=unix', '--format=%gd', query.get('ref')))?.[1]
    const at = (time) => new Date(time + (hub.clock ?? 0))
    if (hub.slowBy) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, hub.slowBy)
    say(`HTTP/2.0 200 OK\nContent-Type: application/json\nDate: ${at(Date.now()).toUTCString()}\n\n${JSON.stringify(seconds ? [{ ref: query.get('ref'), timestamp: at(seconds * 1000).toISOString() }] : [])}`)
  }
  const merged = hub.pulls.find(({ url }) => args.includes(`repos${new URL(url).pathname.replace('/pull/', '/pulls/')}`))
  if (command === 'api' && merged) say(merged.baseBefore)
  // An old name still leads to the new one.
  const asked = args.find((arg) => /^repos\/[^/]+\/[^/]+$/.test(arg))?.slice('repos/'.length)
  if (command === 'api' && asked) {
    const now = hub.renamed?.[asked] ?? asked
    if ([`${owner}/${name}`, ...others].some((one) => one.toLowerCase() === now.toLowerCase())) say(now)
    fail('gh: Not Found (HTTP 404)')
  }
  const compared = args.find((arg) => arg.includes('/compare/'))?.split('/compare/')[1].split('...')
  if (command === 'api' && compared) say(git('merge-base', decodeURIComponent(compared[0]), compared[1]))
  fail(`The stand-in for GitHub doesn't know this: ${[command, ...args].join(' ')}`)
}
