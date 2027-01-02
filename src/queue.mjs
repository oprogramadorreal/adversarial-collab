// The queue: tasks that start on their own, one at a time, when the one before is over and what the user chose for
// the start is true. A task in the queue is a run like any other, only without chats, so all about it is in one
// file from the beginning. Orca can stop the worker at any moment. That's fine until a task is claimed, because
// everything before can be done again. After that, nothing starts again unless the user asks for it.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { endOf, lastRoundOf, refuseUnlessReady, stateOf, WAS_CLOSED } from './finish.mjs'
import { fitting, isAboutTheOneBefore, kindOf, stillGoFor } from './follow.mjs'
import { contains, knownMainBranch, lookAt, lookInside, parentToKeep, remotesOf, reposIn, repositoryOf, whoTookIt } from './git.mjs'
import { lookAtRepository, lookBesides, merge, whyNotMergeable } from './github.mjs'
import { updateFiles } from './install.mjs'
import { branchAsItIs, deleteBranch, latestMain, mainNow, wayTo, whereCommitsGo, whereItIs } from './place.mjs'
import { Problem } from './problem.mjs'
import { detailsOf, openChats, placeOf, settingsNow, teamFor, textOf, titleOf } from './start.mjs'
import { allRuns, commitsOf, createRun, isIn, isOpening, keepText, leadHasTask, listRuns, loadRun, lockWorkspace, pullRequestsOf, replacementOf, replaceRun, startedAt, updateRun } from './store.mjs'
import { shortList } from './text.mjs'
import { approvedRound, isStuck, mayStillWork, queuedViewOf, shownBefore } from './view.mjs'

/** After GitHub didn't merge something, it's asked again when this has passed. Meanwhile, anybody can merge it. */
const ASK_AGAIN_MS = 5 * 60_000

// ---- What's in it --------------------------------------------------------------------------------

/**
 * The task that this one waits for, as { previous, lost }. One that was cancelled no longer counts, so then it's the
 * one before that. If one couldn't start, it's the one that the user started instead. `lost` says what happened
 * when that isn't the task any more that this one's start was chosen for.
 */
export function oneBefore(run, runs = allRuns()) {
  let id = run.queue.after
  let lost = ''
  for (;;) {
    const found = runs.find((other) => other.id === id)
    if (!found) return { previous: null, lost }
    if (found.replacedBy) {
      id = found.replacedBy
      if (runs.find((other) => other.id === id)?.task !== found.task) lost = 'was started again with another text'
    } else if (found.status === 'cancelled') {
      id = found.queue.after
      lost = 'was cancelled'
    } else return { previous: found, lost }
  }
}

/**
 * Another one when somebody changes what a task does: its text, what it finishes with, or where it starts from. On the
 * branch of the one before, that's also what that one does there. Another try has another one too, because it can
 * be on another branch, or go to another repository. It stays the same when the task only starts.
 */
function versionOf(run, runs) {
  const { id, task, goal, queue, formerPullRequests } = run
  const before = queue?.from === 'previous' ? oneBefore(run, runs).previous : null
  return createHash('sha256').update(JSON.stringify([id, kindOf(goal), task, queue?.from, before && versionOf(before, runs), formerPullRequests])).digest('hex').slice(0, 16)
}

/** What the form knows about the task before another one. It sends back the ID and the version that somebody saw. */
export const seenBefore = (run, runs = allRuns()) => (run ? { ...shownBefore(run), version: versionOf(run, runs) } : null)

/**
 * Why the user has to choose again when this task starts and from where, or ''. That was about the task before, and
 * now that's another one, or it was changed.
 */
export function whyChooseAgain({ queue }, { previous, lost }, runs = allRuns()) {
  if (!previous || !isAboutTheOneBefore(queue)) return ''
  const needsIt = queue.when === 'merged' ? 'waits for its merge' : 'starts from its branch'
  const because = (what, and) => `${what}, and this one ${and}. Edit this task to choose again.`
  if (lost) return because(`The task before this one ${lost}`, needsIt)
  if (kindOf(previous.goal) !== queue.afterGoal) return because(`"${previous.title}" finishes with something else now`, needsIt)
  const { id } = previous
  if (stillGoFor(queue, { id, version: queue.afterVersion }, { id, version: versionOf(previous, runs) })) return ''
  const { formerPullRequests: former } = previous
  const links = Object.values(pullRequestsOf(previous)).filter(Boolean).join(', ')
  const what = !former ? 'was changed or started again'
    : former.at(-1) ? `isn't in the same pull request any more${links && `, but in ${links}`}`
    : `only got a pull request after it was approved, ${links}`
  return because(`"${previous.title}" ${what}`, queue.merge ? 'merges it' : 'deletes its branch')
}

/** What the panel says about a task in the queue. */
export function queuedView(run, runs, { isNext, main }) {
  const before = oneBefore(run, runs)
  return queuedViewOf(run, { before: seenBefore(before.previous, runs), again: whyChooseAgain(run, before, runs), isNext, main })
}

/** The tasks that wait in this workspace, in their order. */
export function queueIn(path, runs = allRuns()) {
  const waiting = runs.filter((run) => run.status === 'queued' && isIn(path)(run))
  const idBefore = new Map(waiting.map((run) => [run, oneBefore(run, runs).previous?.id]))
  const ids = waiting.map(({ id }) => id)
  const inOrder = waiting.filter((run) => !ids.includes(idBefore.get(run)))
  for (let i = 0; i < inOrder.length; i++) inOrder.push(...waiting.filter((run) => idBefore.get(run) === inOrder[i].id))
  return inOrder
}

/** The task that a new one would wait for: the last in the queue, or else the newest one that has started. */
export const lastIn = (path, runs = allRuns()) => queueIn(path, runs).at(-1) ?? runs.find((run) => isIn(path)(run) && !run.replacedBy && !['queued', 'cancelled'].includes(run.status))

// ---- Changing it ---------------------------------------------------------------------------------

/**
 * Settings of its own, so what's chosen for other tasks later doesn't change this one. `texts` has the prompts that
 * were edited for this task, with null for the original. One that isn't there is as it is for every new task now.
 */
export const settingsOf = ({ chosen, texts = {} }) => {
  const now = settingsNow()
  return { chosen: chosen ?? now.chosen, texts: Object.fromEntries(Object.entries(now.texts).map(([role, text]) => [role, texts[role] === undefined ? text : textOf(role, texts[role])])) }
}

/** What the run keeps about the queue. `after` and `version` are the task that the user saw as the one before, and `withRemote` the repositories that had a remote then. `wants` is only for the form, when somebody changes this task. */
async function queueFor(request, previous, { chosen, texts }) {
  const { when, from, merge: isMergedForMe, deleteBranch: isDeleted, ultracode, workspace, after, version, goal, wants } = request
  if (!previous) throw new Problem("There's no task here that this one could wait for. Start it as a new task.")
  const choices = { when, from, merge: Boolean(isMergedForMe), deleteBranch: Boolean(isDeleted) }
  const now = seenBefore(previous)
  if (!stillGoFor(choices, { id: after, version }, now)) {
    throw new Problem(`The queue has changed, and this task would come after "${previous.title}" now. Look at the choices again, then save it.`)
  }
  if (JSON.stringify(fitting(choices, previous.goal, goal)) !== JSON.stringify(choices)) throw new Problem(`Those choices don't go together after "${previous.title}".`)
  const isRepo = (await lookAt(workspace)) !== null
  if (when === 'merged' && isRepo && !(await remotesOf(workspace)).length) throw new Problem("This project has no remote, so there's no pull request that could be merged.")
  if (!isRepo) {
    refuseInSeveral(choices)
    await refuseUnlessClear(workspace, from, previous)
  }
  const own = Object.fromEntries(Object.entries(texts).map(([role, { text, isOwn }]) => [role, isOwn ? text : null]))
  const withRemote = await onlyWithRemote(workspace, isRepo ? [''] : await reposIn(workspace))
  return { after: previous.id, afterGoal: kindOf(previous.goal), afterVersion: now.version, ...choices, ultracode, settings: { chosen, texts: own }, wants, withRemote, waiting: null }
}

async function onlyWithRemote(folder, repos) {
  const remotes = await Promise.all(repos.map((repo) => remotesOf(join(folder, repo))))
  return repos.filter((_, index) => remotes[index].length)
}

/** If only some of it worked, there'd be no way back. */
function refuseInSeveral({ merge, deleteBranch }) {
  if (merge || deleteBranch) throw new Problem('In a folder with several repositories, merging and deleting branches is up to you, because it could work in only some of them. Turn that off for this task.')
}

/** The next task only touches the repositories that the ones before changed. A folder without any is fine: a plan needs none. */
async function refuseUnlessClear(folder, from, previous) {
  if (from !== 'default' || previous.goal !== 'plan' || !(await reposIn(folder)).length) return
  throw new Problem("This folder has several repositories, and a plan doesn't say which ones the next task needs. Start it from what the plan was about.")
}

/** Adds a task behind the last one. It's checked like one that starts now, as far as that's possible already. */
export async function addTask(request, { orca }) {
  const settings = settingsOf(request)
  const team = await teamFor(request, { orca, settings })
  return lockWorkspace(request.workspace, async () => {
    const queue = await queueFor(request, lastIn(request.workspace), settings)
    const { task } = team
    return createRun({ version: 1, title: titleOf(task), task, createdAt: Date.now(), status: 'queued', workspace: request.workspace, ...detailsOf({ ...team, goal: request.goal }), queue, asks: [], rounds: [] })
  })
}

/** Changes a task that hasn't started. */
export async function changeTask(id, request, { orca }) {
  const settings = settingsOf(request)
  const team = await teamFor(request, { orca, settings })
  return lockWorkspace(request.workspace, async () => {
    const run = refuseIfStarted(loadRun(id), 'changed')
    const queue = await queueFor(request, oneBefore(run).previous, settings)
    return updateRun(id, (saved) => Object.assign(saved, { title: titleOf(team.task), task: team.task, ...detailsOf({ ...team, goal: request.goal }), queue }))
  })
}

/** Also one that couldn't start, because the others wait for it. */
export const cancelTask = (id) =>
  lockWorkspace(loadRun(id).workspace, () =>
    updateRun(id, (run) => {
      if (!run.queue || run.status !== 'failed' || mayStillWork(run)) refuseIfStarted(run, 'cancelled')
      run.status = 'cancelled'
    })
  )

function refuseIfStarted(run, what) {
  if (run.status === 'cancelled') throw new Problem(`"${run.title}" was cancelled already.`)
  if (run.status !== 'queued') throw new Problem(`"${run.title}" has started already, so it can't be ${what} any more. Tell its lead instead.`)
  return run
}

/**
 * Puts a task that couldn't start back in the queue, as a new run in the same place and with the same choices. If
 * nobody knows whether the old lead got its task, that has to be found out first. When even its chat can't
 * tell, it's up to the user, who says so with `isSure`.
 */
export async function queueAgain(id, { orca, isSure = false }) {
  await findLostLead(id, orca)
  return lockWorkspace(loadRun(id).workspace, () => replaceRun(id, ({ queue, task, title, goal, workspace, lead, reviewers, ...old }) => {
    if (isOpening(id)) throw new Problem(`"${title}" is still opening its chats. Give it a moment.`)
    if (old.replacedBy) throw new Problem(`"${title}" is back in the queue already.`)
    if (!queue || !(old.status === 'failed' || isStuck({ ...old, lead }))) throw new Problem(`"${title}" is going after all. Look at its lead's tab.`)
    if (mayStillWork({ ...old, lead }) && !isSure) throw new Problem(`Nobody knows if the lead of "${title}" got its task. Look at its tab first.`)
    const without = ({ sessionId, step, notOff, ...member }) => ({ ...member, sessionId: null })
    return { version: 1, title, task, createdAt: Date.now(), status: 'queued', workspace, goal: kindOf(goal), lead: without(lead), reviewers: reviewers.map(without), queue: { ...queue, waiting: null, asked: undefined }, asks: [], rounds: [] }
  }))
}

/** Orca's answer can get lost while a lead opens with its task. The run's name is in that task, so its chat can be found. */
async function findLostLead(id, orca) {
  const run = loadRun(id)
  if (replacementOf(run)) return
  // One that went on without that answer has its task for sure, but nobody knows yet which chat it is.
  if (!mayStillWork(run) && (run.lead.sessionId || !['running', 'approved', 'needs-human'].includes(run.status))) return
  const { sessionId, agent } = run.lead
  const taken = new Set(allRuns().flatMap(({ lead, reviewers }) => [lead, ...reviewers].map((member) => member.sessionId)))
  const chats = sessionId ? [sessionId] : (await orca.agents()).filter((chat) => chat.agent === agent && !taken.has(chat.orcaSessionId)).map((chat) => chat.orcaSessionId)
  for (const chat of chats) {
    const { entries } = await orca.read(chat).catch(() => ({ entries: [] }))
    if (!entries.some(({ role, text }) => role === 'user' && text?.includes(run.id))) continue
    return updateRun(id, (saved) => {
      saved.lead.sessionId = chat
      leadHasTask(saved)
    })
  }
}

// ---- What the panel sees -------------------------------------------------------------------------

/** A queued task as the form needs it, to change it. */
export function formOf(id) {
  const run = refuseIfStarted(loadRun(id), 'changed')
  const { task, goal, lead, reviewers, queue: { when, from, merge, deleteBranch, settings, wants, afterVersion: version } } = run
  const before = oneBefore(run)
  return { after: before.previous && !whyChooseAgain(run, before) ? before.previous.id : '', version, task, goal, lead: lead.agent, reviewers: reviewers.map(({ agent }) => agent), when, from, merge, deleteBranch, ...settings, ...(wants && { wants }) }
}

/**
 * The tasks to choose from in a workspace, in their order: the newest one, those that are going, those in the queue,
 * and what they came after. `viewFor(run)` is what the panel says about one that has started.
 */
export function tasksIn(path, { runs, isGoing, viewFor, main }) {
  const here = runs.filter((run) => isIn(path)(run) && !run.replacedBy && run.status !== 'cancelled')
  const queued = queueIn(path, runs)
  const started = here.filter(({ status }) => status !== 'queued')
  const shown = new Set(started.filter(isGoing))
  for (let run of [queued[0], started[0]]) for (; run; run = run.queue ? oneBefore(run, runs).previous : null) if (run.status !== 'queued') shown.add(run)
  return [
    ...started.filter((run) => shown.has(run)).reverse().map(viewFor),
    ...queued.map((run, index) => queuedView(run, runs, { isNext: index === 0, main }))
  ].map(({ id, title, state, queued, chats }) => ({ id, title, ...state, isQueued: Boolean(queued), note: queued?.waiting ?? null, chats }))
}

/** What a task for the queue starts with, as far as that's known before its turn, for `seePrompts`. */
export async function placeLater({ workspace, goal, after, when, from }) {
  const previous = loadRun(after)
  const isPlanBefore = previous.goal === 'plan'
  const main = (await knownMainBranch(workspace)) ?? 'main'
  const branch = from === 'default' ? main : (shownBefore(previous).branch ?? 'BRANCH-BEFORE')
  const pullRequest = previous.goal === 'pr' ? 'LINK' : null
  const work = isPlanBefore ? null : { branch: shownBefore(previous).branch ?? 'BRANCH-BEFORE', pullRequest, isMerged: when === 'merged', isHere: branch === shownBefore(previous).branch }
  const before = { title: previous.title, plan: isPlanBefore ? 'PLAN-FILE' : null, places: [{ repo: '', from: branch === main ? 'default' : from, branch, commit: 'COMMIT', main, isHere: true, pullRequest: from === 'previous' ? pullRequest : null, work }] }
  if (goal === 'plan') return { goal, project: null, repos: null, before }
  const [project, [remote]] = await Promise.all([lookAt(workspace), remotesOf(workspace)])
  const repos = project ? null : await lookInside(workspace, goal === 'current-branch')
  if (project && goal === 'current-branch') Object.assign(project, { branch, remote: remote?.name })
  return { goal: goal === 'pr' && project && !remote ? 'branch' : goal, project, repos, before }
}

// ---- Going on with it ----------------------------------------------------------------------------

/**
 * Looks at the first task of every queue, and starts those whose turn it is. Answers whether any task is waiting.
 * `workspaces` are those that are open in Orca, as { path, selector }, because chats can only open there.
 * `checkNode` throws when the agents couldn't run their commands. `isStarting(path)` says that the user is
 * starting a task there right now.
 */
export async function goThrough({ orca, workspaces, checkNode = async () => {}, isStarting = () => false, quietMs }) {
  const runs = allRuns()
  const first = workspaces.flatMap(({ path, selector }) => queueIn(path, runs).slice(0, 1).map(({ id }) => ({ id, selector })))
  await Promise.all(first.map(({ id, selector }) => goOn(id, { orca, selector, checkNode, isStarting, quietMs })))
  return first.length > 0
}

async function goOn(id, context) {
  const { orca } = context
  for (;;) {
    const run = loadRun(id)
    if (run.status !== 'queued') return
    let claimed
    try {
      // The first look can take a while, and most of the time the answer is no. So nobody has to wait for it.
      await lookBefore(run, context)
      claimed = await lockWorkspace(run.workspace, () => claim(id, context))
    } catch (error) {
      return keepReason(id, error)
    }
    if (claimed === 'look again') continue
    // What goes wrong from here on is in the run.
    return claimed && openChats(claimed.run, claimed.ready, { orca, focus: false }).catch(() => {})
  }
}

const keepReason = async (id, error) => {
  const isSame = ({ status, queue }) => status !== 'queued' || queue.waiting === error.message
  if (isSame(loadRun(id))) return
  await updateRun(id, (run) => void (isSame(run) || (run.queue.waiting = error.message)))
}

/** Throws why this task can't start now. Otherwise it's what the one before left behind. Changes nothing. */
async function lookBefore(run, { orca, isStarting, quietMs }) {
  const { queue, workspace } = run
  const lookUp = () => {
    const before = oneBefore(run)
    if (!before.previous) throw new Problem('The task before this one is gone, so nobody can tell if it was finished. Cancel this one, and add it again.')
    const again = whyChooseAgain(run, before)
    if (again) throw new Problem(again)
    return before.previous
  }
  await findLostLead(lookUp().id, orca)
  const chats = await orca.agents()
  // Again, because a review can have ended meanwhile. What the user chose has to go for exactly this one.
  const previous = lookUp()
  const ends = await endOf(previous, { chats, orca, quietMs })
  if (queue.when === 'merged') {
    for (const end of ends) {
      const folder = join(workspace, end.repo)
      end.isKnown = Boolean(pullRequestsOf(previous)[end.repo])
      const besides = end.pullRequest && !(end.isKnown && end.isMerged) ? await lookBesides(folder, end.pullRequest, end) : {}
      if (besides.isMerged) await refuseUnlessReady(folder, besides.pullRequest, { commit: end.commit, its: `Another pull request of "${previous.title}", ${besides.pullRequest.url},` })
      end.method = await refuseUnlessMerged(run, previous, Object.assign(end, besides))
    }
  }
  if (isStarting(workspace)) throw new Problem('Another task is just starting here.')
  await refuseIfBusy(run, previous, { chats, orca })
  return { previous, ends }
}

/**
 * Fine as well when this task is going to merge it, and GitHub would let it. Then it returns how that repository does it.
 * The user lets one pull request be merged, which is the one from the review. Nobody chooses one for them.
 */
async function refuseUnlessMerged({ workspace, queue }, { title }, { repo, commit, pullRequest, isMerged, isClosed, isKnown, elsewhere, isMergedThere }) {
  if (isMerged) return
  if (isClosed) throw new Problem(`"${title}" is finished, but its pull request ${WAS_CLOSED}`)
  if (!pullRequest) throw new Problem(`"${title}" is finished, but it has no pull request that could be merged.`)
  const { main, method } = await lookAtRepository(join(workspace, repo), pullRequest.url)
  const { baseRefName: into } = pullRequest
  if (!queue.merge) throw new Problem(`"${title}" is finished. This starts when somebody has merged its pull request${into === main ? '' : `, and that work is in ${main}. It goes into ${into} for now`}.`)
  if (into !== main) throw new Problem(`The pull request of "${title}" goes into ${into}, and not into ${main}, so it isn't merged from here.`)
  if (!isKnown) throw new Problem(`"${title}" had no pull request yet when it was approved, so none is merged from here. Merge the right one yourself, or edit this task.`)
  if (isMergedThere) throw new Problem(`"${title}" was merged with ${elsewhere} already. ${pullRequest.url} goes into another project, so it isn't merged from here. Merge it yourself, or edit this task.`)
  if (elsewhere) throw new Problem(`"${title}" has an open pull request in another project too, ${elsewhere}. Nobody said which one to merge. Merge the right one yourself, or close the other one.`)
  const why = whyNotMergeable(pullRequest)
  if (why) throw new Problem(`"${title}" is finished, but it can't be merged now. ${why}`)
  const { asked } = queue
  if (asked?.commit === commit && Date.now() - asked.at < ASK_AGAIN_MS) throw new Problem(asked.problem ?? `GitHub was asked to merge "${title}", and it hasn't done it yet.`)
  return method
}

/** Never two at once in the same files, also when the other one isn't from the queue. */
async function refuseIfBusy(run, previous, { chats, orca }) {
  for (const other of listRuns().filter(isIn(run.workspace))) {
    if (other.id === previous.id) continue
    if (other.status === 'starting' && (!isStuck(other) || isOpening(other.id))) throw new Problem(`"${other.title}" is just starting here.`)
    if (other.status === 'running' && (await isStillGoing(other, { chats, orca }))) throw new Problem(`"${other.title}" is still going here, and two at once would change the same files. If you gave it up, close its lead's tab.`)
  }
  const busy = chats.find(({ state, worktreeId }) => state === 'working' && worktreeId?.includes('::') && isIn(worktreeId.split('::')[1])(run))
  if (busy) throw new Problem(`Another agent is working here now${busy.title ? `: ${busy.title}` : ''}.`)
}

/** Chats that had stopped when their tab was closed. They don't have to be read every time. */
const stopped = new Set()

/** Whoever gives a task up closes its tabs. Then only what its chat is doing right now counts. */
async function isStillGoing({ id, lead }, { chats, orca }) {
  if (!lead.sessionId) await findLostLead(id, orca)
  const { sessionId } = loadRun(id).lead
  if (!sessionId) return false
  if (chats.some(({ orcaSessionId }) => orcaSessionId === sessionId)) return true
  if (stopped.has(sessionId)) return false
  if ((await stateOf(sessionId, { chats, orca })) === 'working') return true
  stopped.add(sessionId)
  return false
}

/**
 * Does what the user chose, gets the project ready, and marks the task as started. Everybody who starts, changes or
 * cancels a task here waits for this, so it looks at everything again: the choices can be new. All that doesn't need
 * the project comes before that look, also because nothing should be merged for a task that can't start.
 */
async function claim(id, context) {
  const { orca, selector, checkNode } = context
  const run = loadRun(id)
  if (run.status !== 'queued') return null
  const { queue, task, goal, workspace } = run
  await checkNode()
  const request = { task, goal, workspace, selector, lead: run.lead.agent, reviewers: run.reviewers.map(({ agent }) => agent), ultracode: queue.ultracode }
  const team = await teamFor(request, { orca, settings: settingsOf(queue.settings) })
  const { previous, ends } = await lookBefore(run, context)
  if (ends.some(({ repo }) => repo)) refuseInSeveral(queue)
  // Whoever presses Start from now on waits for this, and then hears that this one was first.
  const inTheEnd = { ...context, isStarting: () => false }
  // Only once: every change to a file makes the worker look again.
  if (!previous.isMerged && ends.length && ends.every(({ isMerged }) => isMerged)) await updateRun(previous.id, (saved) => void (saved.isMerged = true))
  if (queue.merge && ends.some(({ isMerged }) => !isMerged)) {
    // GitHub only makes sure of the commit. So right before it's asked, everything else is looked at once more: the checks,
    // and what the pull request is compared with. With an older base, it would bring in what nobody reviewed.
    const now = await lookBefore(run, inTheEnd)
    if (!now.ends[0].isMerged) await askToMerge(run, now.previous, now.ends[0])
    return 'look again'
  }
  const places = await placesFor(run, previous, ends)
  // Getting this far takes a moment, and everything can change in it: a check fails, or somebody pushes or takes a
  // merge out again. When all of it is the same the second time, it was all true at once.
  const now = await lookBefore(run, inTheEnd)
  if (inShort(now, await placesFor(run, now.previous, now.ends)) !== inShort({ previous, ends }, places)) throw hasChanged(previous)
  await goThere(run, previous, places)
  if (queue.deleteBranch && !queue.isDeleted) {
    const [end] = ends
    const approval = previous.rounds.find(({ result, target }) => result === 'approved' && target === end.commit)
    await deleteBranch(workspace, end, { main: places[0].main, since: startedAt(previous), until: approval?.approvedAt })
    // Only once. This can still have to wait after that, and then somebody can bring the branch back.
    await updateRun(id, (saved) => void (saved.queue.isDeleted = true))
  }

  const place = await placeOf(request)
  for (const { repo, from, onto } of places) {
    if (from === 'previous' && goal === 'pr') Object.assign(repo ? place.repos[repo] : place.project, { onto: await parentToKeep(join(workspace, repo), onto) })
  }
  // What it's about can be something else than what's checked out, and the task after it can go on from there.
  if (goal === 'plan') {
    for (const { repo, branch: name, commit: head, pullRequest, pushedTo, onto } of places) {
      // On the remote, it can have another name than here.
      const about = { branch: onto?.branch ?? name, name, head, pullRequest, ...pushedTo }
      if (!repo) place.about = { ...place.about, ...about }
      else if (place.about?.repos) place.about.repos[repo] = { ...place.about.repos[repo], ...about }
    }
  }
  const plan = approvedRound(previous)?.plan
  const before = {
    title: previous.title,
    plan: plan ? keepText(previous.id, `plan-${approvedRound(previous).number}.md`, plan) : null,
    places: places.map(({ onto, target, pushedTo, ...place }) => place)
  }
  const ready = { ...team, ...place, before }
  updateFiles(ready.installed)
  await refuseIfItGoesOn(run, previous, context)
  await updateRun(id, (saved) => {
    refuseIfStarted(saved, 'started')
    Object.assign(saved, { status: 'starting', startedAt: Date.now(), ...detailsOf(ready) })
    // The review looks for this one first, because that's the one that its agents hear about.
    if (goal === 'current-branch') saved.pullRequests = Object.fromEntries(places.filter(({ pullRequest }) => pullRequest).map(({ repo, pullRequest }) => [repo, pullRequest]))
    saved.queue.waiting = null
  })
  return { run: loadRun(id), ready }
}

const inShort = ({ previous, ends }, places) => JSON.stringify([previous.id, approvedRound(previous)?.number, ends.map(({ repo, commit, isMerged }) => [repo, commit, isMerged]), places])
const hasChanged = ({ title }) => new Problem(`Something about "${title}" has just changed.`)

/** The very last look, so that two never work at once. It only asks Orca, because that's quick. */
async function refuseIfItGoesOn(run, previous, { orca, quietMs }) {
  const chats = await orca.agents()
  const round = await lastRoundOf(loadRun(previous.id), { chats, orca, quietMs })
  if (round.number !== approvedRound(previous)?.number) throw hasChanged(previous)
  await refuseIfBusy(run, previous, { chats, orca })
}

/**
 * Only when the task before is still just as it was when this one looked at it, because a review can have ended since
 * then. It's saved before GitHub is asked, so a worker that stops right then doesn't ask again at once.
 */
async function askToMerge({ id, workspace }, previous, { repo, commit, method, pullRequest: { url } }) {
  const keep = (problem) => updateRun(id, (saved) => void (saved.queue.asked = { commit, at: Date.now(), problem }))
  await updateRun(previous.id, (saved) => {
    if (JSON.stringify(saved) !== JSON.stringify(previous)) throw hasChanged(previous)
  })
  await keep()
  try {
    await merge(join(workspace, repo), url, commit, method)
  } catch (error) {
    await keep(error.message)
  }
}

// ---- Where it starts -----------------------------------------------------------------------------

/** The repositories that the tasks before this one changed. In a folder with several, the others stay as they are. */
function reposBefore(run) {
  const runs = allRuns()
  const repos = new Set()
  for (let before = oneBefore(run, runs).previous; before; before = before.queue ? oneBefore(before, runs).previous : null) {
    const round = approvedRound(before)
    if (round) for (const { repo } of commitsOf(before, round)) repos.add(repo)
  }
  return [...repos].sort()
}

/**
 * The project on GitHub whose default branch counts for this task, or null for the one of the first remote. It's where
 * the last pull request before this task is. In a fork, both have a default branch with the same name.
 */
function projectFor(run, repo) {
  const runs = allRuns()
  for (let before = oneBefore(run, runs).previous; before; before = before.queue ? oneBefore(before, runs).previous : null) {
    const link = pullRequestsOf(before)[repo]
    if (link) return repositoryOf(link)
    const place = before.before?.places.find((one) => one.repo === repo)
    if (place) return place.project
  }
  return null
}

/** Without its remote, a project would only get a branch here, and the user chose something else. */
async function refuseWithoutRemote({ workspace, queue }, repos) {
  const had = repos.filter((repo) => queue.withRemote?.includes(repo))
  const has = await onlyWithRemote(workspace, had)
  const gone = had.filter((repo) => !has.includes(repo))
  if (gone.length) throw new Problem(`${gone[0] ? `In ${shortList(gone)}: There` : 'There'} was a remote when you chose this, and now there's none, so the work would only stay here. Add the remote again, or edit this task if that's what you want.`)
}

/** Where this task starts in each repository, in the words of `handover`, with how to get there as `target`. */
async function placesFor(run, previous, ends) {
  const { workspace, queue } = run
  const isRepo = (await lookAt(workspace)) !== null
  await refuseWithoutRemote(run, isRepo ? [''] : await reposIn(workspace))
  if (!isRepo) await refuseUnlessClear(workspace, queue.from, previous)
  if (!isRepo && previous.goal === 'plan') return placesAfterPlan(run, previous)
  const repos = isRepo ? [''] : queue.from === 'default' ? reposBefore(run) : ends.map(({ repo }) => repo)
  const places = []
  for (const repo of repos) places.push({ repo, ...(await inRepo(repo, () => placeIn(join(workspace, repo), run, previous, ends.find((end) => end.repo === repo), projectFor(run, repo)))) })
  return places
}

/** What goes wrong in one of several repositories says where. */
async function inRepo(repo, action) {
  try {
    return await action()
  } catch (error) {
    if (repo && error instanceof Problem) throw new Problem(`In ${repo}: ${error.message}`, error)
    throw error
  }
}

/**
 * A plan about a folder with several repositories doesn't say which ones the next task needs. So none of them is
 * switched, and each has to be on the branch that the plan was about, with everything that the plan was about. One that
 * is on its default branch isn't worth a word.
 */
async function placesAfterPlan(run, previous) {
  const { workspace, goal } = run
  const repos = await reposIn(workspace)
  const planned = previous.about?.repos
  if (!planned && (repos.length || previous.about)) throw new Problem(`Nobody knows which branches "${previous.title}" was about. Remove this task, and start it as a new one.`)
  const gone = Object.keys(planned ?? {}).filter((repo) => !repos.includes(repo))
  if (gone.length) throw new Problem(`"${previous.title}" was also about ${shortList(gone)}, and there's no repository there any more. Bring it back, or remove this task and start it as a new one.`)
  const places = []
  for (const repo of repos) {
    const place = await inRepo(repo, () => placeAfterPlan(join(workspace, repo), goal, previous, planned[repo] ?? {}, projectFor(run, repo)))
    if (place) places.push({ repo, ...place })
  }
  return places
}

async function placeAfterPlan(folder, goal, previous, about, project) {
  const { branch: was } = about
  const { branch: now, head } = (await lookAt(folder)) ?? {}
  if (!was) {
    if (about.head && now) throw new Problem(`"${previous.title}" was about commit ${about.head.slice(0, 7)} without a branch, and ${now} is checked out now. Go back to that commit first.`)
    return refuseUnlessPlanned(folder, previous, about, { name: 'what is checked out', commit: head })
  }
  if (goal !== 'plan' && now !== was) throw new Problem(`"${previous.title}" was about ${was}, and ${now ? `${now} is` : 'no branch is'} checked out now. Switch to ${was} first.`)
  const { branch: main, isAway } = await mainNow(folder, project)
  const latest = was === main && !isAway ? await latestMain(folder, project) : null
  // A plan switches nothing, so it can be about the newest default branch whatever is checked out.
  const wanted = goal === 'plan' ? about.head : head
  // The name alone doesn't say that it's the same one, as in `placeIn`.
  const isMain = Boolean(latest) && (!wanted || (await contains(folder, latest.commit, wanted)))
  const end = isMain && goal === 'plan' ? latest : await branchAsItIs(folder, about, isMain ? 'plan' : goal)
  const { branch, name = branch, commit, remote } = end
  await refuseUnlessPlanned(folder, previous, about, { name: was, commit })
  const why = whyNotOn({ ...end, isOwnMain: was === main && !isMain }, goal)
  if (why) throw new Problem(`${why} Remove this task, and start it as a new one.`)
  if (isMain && now === was && head === commit && !about.remote && !about.pullRequest) return null
  const pullRequest = await sharedPullRequest(folder, goal, about)
  return { from: isMain ? 'default' : 'previous', branch: name, commit, main, project, pullRequest, work: null, isHere: head === commit, pushedTo: placeOfPush(about), onto: { branch, name, remote, commit, pullRequest }, target: null }
}

/** The pull request of the branch that the next task goes on with. */
const sharedPullRequest = async (folder, goal, before) => (goal === 'current-branch' ? whereCommitsGo(folder, before) : (before.pullRequest ?? null))

/** Where that branch was pushed, for the tasks after the next one. */
const placeOfPush = ({ remote, addresses }) => (remote ? { remote, addresses } : undefined)

/** What a plan was about can be gone, when somebody made its branch again from somewhere else. Newer commits on top are fine. */
async function refuseUnlessPlanned(folder, { title }, { head }, { name, commit }) {
  if (head && !(commit && (await contains(folder, commit, head)))) throw new Problem(`"${title}" was about commit ${head.slice(0, 7)}, and ${name} doesn't have that here. Bring it up to date first.`)
}

/** Why the next task can't go on from the branch that the one before left, or ''. A plan only reads it. */
const whyNotOn = ({ name, isMerged, isFork, isOwnMain, pullRequest }, goal) =>
  isMerged && goal !== 'plan' ? `${name} was merged into ${pullRequest.baseRefName} already, so what's added to it now would never get there.`
    : isFork && goal === 'pr' ? `${name} is in a fork, so a pull request can't go into it.`
    : isOwnMain && goal === 'pr' ? `${name} here has commits that aren't in the default branch of the project, so a pull request would bring them along.` : ''

async function placeIn(folder, { goal, queue }, previous, end, projectBefore) {
  const url = end?.pullRequest?.url ?? null
  const project = url ? repositoryOf(url) : projectBefore
  const isPlan = goal === 'plan'
  /** A plan reads the project at that commit, so nothing is switched for it. */
  const isHere = async (commit) => !isPlan || (await lookAt(folder)).head === commit
  const on = queue.from === 'previous' ? (end?.name ?? previous.about?.branch) : null
  if (queue.from === 'previous' && !on) throw new Problem(`"${previous.title}" wasn't on a branch, so there's none to go on with. Edit this task to start from the default branch.`)
  const { branch: main, isAway } = on ? await mainNow(folder, project) : {}
  const latest = !on || (on === main && !isAway) ? await latestMain(folder, project) : null
  const isThere = Boolean(latest && end?.isMerged) && (await hasMerged(folder, latest.commit, url))
  const wanted = end?.commit ?? previous.about?.head
  const hasIt = Boolean(latest) && (isThere || !wanted || (await contains(folder, latest.commit, wanted)))

  const before = end ? { ...end, pullRequest: url } : previous.about

  // A fork has a default branch of its own with the same name, so the name alone doesn't say that it's the same one.
  if (on && !hasIt) {
    const from = end ?? (await branchAsItIs(folder, previous.about, goal))
    const { branch, name, commit } = from
    if (!end) await refuseUnlessPlanned(folder, previous, previous.about, { name: branch, commit })
    const why = whyNotOn({ ...from, isOwnMain: on === main }, goal)
    if (why) throw new Problem(`${why} Edit this task to start from the default branch.`)
    const remote = goal === 'pr' && end ? await whereItIs(folder, { ...end, pullRequest: url }) : from.remote
    const pullRequest = await sharedPullRequest(folder, goal, before)
    return {
      from: 'previous', branch: name, commit, main, project, pullRequest,
      work: end ? { branch: name, pullRequest: url, isMerged: end.isMerged, isHere: true } : null,
      isHere: await isHere(commit),
      pushedTo: placeOfPush(before),
      onto: { branch, name, remote, commit, pullRequest },
      target: isPlan ? null : { branch, commit, remote, main }
    }
  }

  const { branch, commit, remote } = latest
  // The task before doesn't have to change every repository that the ones before it did.
  if (queue.when === 'merged' && end && !isThere) {
    const { baseRefName: into } = end.pullRequest
    throw new Problem(`"${previous.title}" was merged into ${into}, but ${branch} doesn't have it ${into === branch ? 'any more' : 'yet'}.`)
  }
  return {
    from: 'default', branch, commit, main: branch, project,
    // Work on the default branch itself can have a pull request too, which goes somewhere else.
    ...(on && !isThere ? { pullRequest: await sharedPullRequest(folder, goal, before), pushedTo: placeOfPush(before) } : { pullRequest: null }),
    work: end ? { branch: end.name, pullRequest: url, isMerged: isThere, isHere: hasIt } : null,
    isHere: await isHere(commit),
    // Only commits that stay on it need the branch itself. Another folder can have it checked out.
    target: isPlan ? null : goal === 'current-branch' ? { branch, commit, remote, main: branch, isBehindFine: true } : { commit, remote, main: branch }
  }
}

/**
 * Whether this commit has what was merged with a pull request. In a stack that can get there one branch at a time, and
 * squashed on the way. Then only GitHub knows the commits that brought it in. That one of them went into the right
 * branch isn't enough, because somebody can have taken it out again.
 */
async function hasMerged(folder, commit, url) {
  for (const { commit: merged } of await whoTookIt(folder, { pullRequest: url })) if (await contains(folder, commit, merged)) return true
  return false
}

/** All of them are looked at before the first one is switched. */
async function goThere({ workspace }, previous, places) {
  const ways = []
  for (const { repo, target } of places) {
    const start = repo ? previous.start.repos?.[repo] : (previous.about ?? previous.start)
    if (target) ways.push({ repo, go: await inRepo(repo, () => wayTo(join(workspace, repo), target, start?.changes)) })
  }
  for (const { repo, go } of ways) await inRepo(repo, () => go?.())
}
