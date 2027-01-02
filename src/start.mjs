// Opens the reviewers and the lead, each in its own chat tab, and gives them their prompts.
import { setTimeout as sleep } from 'node:timers/promises'
import { AGENTS, canReview, namesOf, reviewersFor } from './agents.mjs'
import * as realOrca from './orca.mjs'
import { LONGEST_TEXT } from './fields.mjs'
import { lookAt, lookInside, pushCommand, remoteFor, remotesOf } from './git.mjs'
import { endingFor, handover } from './handover.mjs'
import { quotedHelper, updateFiles } from './install.mjs'
import { chosenModels, setupsFor } from './models.mjs'
import { Problem } from './problem.mjs'
import { dropPrompts, fill, hasOwnPrompt, keepPrompt, originalPrompt, ownPrompt, tidy } from './prompts.mjs'
import { allRuns, createRun, isIn, isOpening, keepText, listRuns, lockWorkspace, replacementOf, replaceRun, startedAt, updateRun, whileOpening } from './store.mjs'
import { fitsInACommand, shortList } from './text.mjs'
import { switchUltracode } from './ultracode.mjs'

/** Who has which seat, from one agent for each. */
const seatsFor = (agents) =>
  agents.map((agent, index) => {
    const letter = 'AB'[index]
    return { letter, name: agents.length === 1 ? 'Reviewer' : `Reviewer ${letter}`, agent }
  })

/** What a person chose for every new task. A task uses what this says at the moment it's started. */
export const settingsNow = () => ({ chosen: chosenModels(), texts: { lead: textOf('lead'), reviewer: textOf('reviewer') } })

/**
 * `reviewers` has the agent of each one. It can also be only how many, and then they're the ones chosen in the panel.
 * `leadChat` is set when the lead is a chat that's already open: only the reviewers open then, and
 * the lead's instructions come back in `leadPrompt` for that chat to read. `notes` is for the user.
 * `ultracode` has the seats where the panel shows it as on, and is left out when nobody used the panel.
 * `insteadOf` is a task that couldn't start. What waited for that one in the queue waits for this one from now on.
 * `onCreated` gets the run before any chat opens. From then on, a failure is also saved in the run.
 * After `until`, nothing opens any more, because whoever asked has stopped waiting.
 */
export async function startRun(request, { orca = realOrca, onCreated = () => {}, settings = settingsNow(), until = Infinity } = {}) {
  const askedAt = Date.now()
  const { run, ready } = await lockWorkspace(request.workspace, async () => {
    const newest = listRuns().find(isIn(request.workspace))
    const { insteadOf } = request
    if (insteadOf) refuseUnlessFailed(allRuns().find(({ id }) => id === insteadOf))
    if (newest?.queue && startedAt(newest) >= askedAt) throw new Problem(`"${newest.title}" has just started here from the queue. Two at once would change the same files.`)
    const team = await teamFor(request, { orca, settings })
    const ready = { ...team, ...(await placeOf(request)) }
    if (Date.now() > until) throw new Problem('Orca took too long to answer, so nothing was started. Try again.')
    updateFiles(ready.installed)
    const details = { version: 1, title: titleOf(ready.task), task: ready.task, createdAt: Date.now(), status: 'starting', workspace: request.workspace, ...detailsOf(ready), asks: [], rounds: [] }
    // All of that took a moment, and the lead can have said in it that it has its task.
    const run = insteadOf ? await replaceRun(insteadOf, (old) => refuseUnlessFailed(old) ?? details) : createRun(details)
    return { run, ready }
  })
  onCreated(run)
  return openChats(run, ready, { orca })
}

/** Only a start that went wrong can be tried again. The form can be from before that, for example when it was sent twice. */
function refuseUnlessFailed(old) {
  if (!old) throw new Problem('Nobody can tell if this task has started already. Look for its tabs first. If there are none, start it as a new task.')
  if (isOpening(old.id)) throw new Problem(`"${old.title}" is still opening its chats. Give it a moment.`)
  if (old.replacedBy || !['failed', 'starting'].includes(old.status)) throw new Problem(`"${old.title}" has started already. Go back to the last task to see it. If you want this one too, press New task there.`)
}

/** Checks who works on a task and what they start with. It doesn't look at the project, so it's also for a task that starts later. */
export async function teamFor(request, { orca, settings }) {
  const { workspace, selector = `path:${workspace}`, leadChat = null, goal } = request
  const task = request.task?.trim()
  if (!task) throw new Problem('Write what you want done first.')
  const { chosen } = settings
  const installed = await orca.installedAgents()
  const { lead, reviewers } = settle(request, chosen.reviewers, installed)
  for (const agent of [lead, ...reviewers.map(({ agent }) => agent)]) {
    if (!installed.includes(agent)) throw new Problem(`Orca can't find ${AGENTS[agent]} on this computer.`)
  }
  const texts = Object.fromEntries(ROLES.map((role) => [role, usable(role, settings.texts[role], { lead, reviewers, goal })]))
  const nameOf = { lead: 'the lead', ...Object.fromEntries(reviewers.map(({ letter, name }) => [letter, reviewers.length === 1 ? 'the reviewer' : name])) }
  // A chat that's already open keeps the model it has.
  const setups = await setupsFor(
    [
      { seat: leadChat ? null : 'lead', agent: lead, who: nameOf.lead },
      ...reviewers.map(({ letter, agent }) => ({ seat: letter, agent, who: nameOf[letter] }))
    ],
    chosen,
    selector,
    orca,
    request.ultracode
  )
  return { task, selector, leadChat, installed, lead, reviewers, texts, nameOf, setups }
}

/** What a run remembers from `teamFor` and `placeOf`. `before` is only there for a task from the queue. */
export function detailsOf({ lead, reviewers, setups, leadChat, goal, project, repos, about, before }) {
  const [leadSetup, ...reviewerSetups] = setups.map(({ leftOut, ...setup }) => setup)
  return {
    goal,
    start: repos ? { repos } : { head: project?.head ?? null, branch: project?.branch ?? null, remote: project?.remote, isNew: project?.isNew, addresses: project?.addresses, changes: project?.changes ?? {}, onto: project?.onto },
    // A plan has no commits, but the task after it can go on from the branch that it was about.
    ...(about && { about }),
    ...(before && { before }),
    lead: { agent: lead, sessionId: leadChat, ...leadSetup },
    reviewers: reviewers.map((reviewer, index) => ({ ...reviewer, sessionId: null, ...reviewerSetups[index] }))
  }
}

/** Opens the reviewers and then the lead, which only comes to the front when the person has just pressed Start. */
export const openChats = (run, ready, options) => whileOpening(run.id, () => openEach(run, ready, options))

async function openEach(run, { texts, selector, leadChat, nameOf, setups, task, project, repos, before }, { orca, focus: isInFront = true }) {
  const { title, goal, reviewers, lead: { agent: lead } } = run
  const seats = ['lead', ...reviewers.map(({ letter }) => letter)]
  const notes = setups.flatMap(({ leftOut }, index) => (leftOut ? [`Ultracode is saved as on for ${nameOf[seats[index]]}, but it can't be turned on in this task. ${leftOut}`] : []))

  /**
   * The computer can have slept in the middle of this, and then somebody started the task again. Only one lead gets it, so
   * this looks while nobody else can change the run, right before that one is saved as the lead.
   */
  const refuseIfReplaced = (saved) => {
    if (replacementOf(saved)) throw new Problem('It was started again in the meantime.')
  }

  /** `memberIn` finds the agent in a saved run. */
  const open = async ({ agent, model, effort, ultracode, letter = 'lead' }, { name, text }, focus, memberIn) => {
    // Only Claude Code has Ultracode, and it's on or off before the task gets there.
    const hasSwitch = agent === 'claude'
    /** The others get their task as they open. Until Orca answers, nobody knows if the lead already has it. */
    const isUnsure = !hasSwitch && letter === 'lead'
    if (isUnsure) {
      await updateRun(run.id, (saved) => {
        refuseIfReplaced(saved)
        memberIn(saved).step = 'sending'
      })
    }
    const sessionId = await orca.launchChat({ agent, workspace: selector, prompt: hasSwitch ? '' : text, model, effort, focus }).catch(async (error) => {
      if (isUnsure && !orca.mayHaveOpened(error)) await updateRun(run.id, (saved) => void delete memberIn(saved).step)
      throw error
    })
    /** Saved at once, so a run that dies right after knows the chat is open, and how far it got. */
    const save = (step, more) =>
      updateRun(run.id, (saved) => {
        if (letter === 'lead' && step === 'sending') refuseIfReplaced(saved)
        Object.assign(memberIn(saved), { sessionId, step, ...more })
        // A quick lead can be further already: its first command, or even its review, can come before Orca's answer.
        if (letter === 'lead' && !step && saved.status === 'starting') saved.status = 'running'
      })
    await save(hasSwitch ? 'opening' : undefined)
    // A plain tab name is only cosmetic.
    await orca.rename(sessionId, `${name}: ${title}`).catch(() => {})
    if (!hasSwitch) return
    const notOff = await switchUltracode(sessionId, Boolean(ultracode), nameOf[letter], orca)
    if (notOff) notes.push(`Ultracode may be on for ${nameOf[letter]}, if the Claude Code settings turn it on for every chat. This Claude Code can't turn it off for one chat. ${notOff}`)
    await save('sending', { notOff })
    try {
      await orca.send(sessionId, text)
    } catch (error) {
      // Orca knows for sure that it didn't get there.
      if (error.data?.effectsApplied === false) await save('opening')
      if (error.data?.effectsApplied === false || !(await hasTask(sessionId, text, orca))) throw error
    }
    await save()
  }

  try {
    const promptsWith = (task) => {
      const details = { lead, reviewers, goal, project, repos, before, run: run.id, task }
      const [forLead] = fillFor('lead', texts.lead, leadChat ? { ...details, task: "The task is the user's request in this chat." } : details)
      const forReviewers = fillFor('reviewer', texts.reviewer, details)
      const areShort = [...forReviewers, ...(leadChat ? [] : [forLead])].every(({ text }) => fitsInACommand(text))
      return { forLead, forReviewers, areShort }
    }
    let prompts = promptsWith(task)
    if (!prompts.areShort) prompts = promptsWith(`The request is long, so it's in a file. Read all of it first:\n${keepText(run.id, 'request.md', task)}`)
    if (!prompts.areShort) throw new Problem('Your own prompts are too long to start an agent with. Make them shorter in the panel.')
    const { forLead, forReviewers } = prompts
    // Reviewers first: if one can't open, the lead never starts without it.
    for (const [index, prompt] of forReviewers.entries()) {
      await open(run.reviewers[index], prompt, false, (saved) => saved.reviewers[index])
    }
    if (leadChat) {
      await updateRun(run.id, (saved) => {
        refuseIfReplaced(saved)
        saved.status = 'running'
      })
    } else {
      await open(run.lead, forLead, isInFront, (saved) => saved.lead)
    }
    return { id: run.id, title, goal, leadPrompt: forLead.text, notes }
  } catch (error) {
    await updateRun(run.id, (saved) => {
      // The lead has its task after all, and already runs commands.
      if (saved.status !== 'starting') return
      saved.status = 'failed'
      saved.problem = error.message
    })
    throw error
  }
}

/** Orca's answer to sending the task got lost. The chat itself shows if it arrived. */
async function hasTask(sessionId, text, orca) {
  const plain = (some) => some?.replace(/\s+/g, ' ').trim().slice(0, 500)
  for (let triesLeft = 4; ; triesLeft--) {
    const { entries } = await orca.read(sessionId).catch(() => ({ entries: [] }))
    if (entries.some((entry) => entry.role === 'user' && plain(entry.text) === plain(text))) return true
    if (!triesLeft) return false
    await sleep(1000)
  }
}

/** Checks the choices, and turns them into who does what. `picked` are the reviewers for when there's only a count. */
function settle({ lead, reviewers = 1, goal }, picked, installed) {
  const known = Object.keys(AGENTS)
  if (!known.includes(lead)) throw new Problem(`The lead must be ${known.slice(0, -1).join(', ')} or ${known.at(-1)}.`)
  const count = Array.isArray(reviewers) ? reviewers.length : Number(reviewers)
  if (count !== 1 && count !== 2) throw new Problem('Choose 1 or 2 reviewers.')
  const agents = Array.isArray(reviewers) ? reviewers : reviewersFor(lead, picked, installed).slice(0, count)
  const unknown = agents.find((agent) => !known.includes(agent))
  if (unknown !== undefined) throw new Problem(`There's no agent called "${unknown}". Choose from ${known.join(', ')}.`)
  if (agents.includes(lead)) throw new Problem(`${AGENTS[lead]} leads this task, so it can't review it too. Choose another agent as the reviewer.`)
  if (!['pr', 'current-branch', 'plan'].includes(goal)) throw new Problem('The goal must be pr, current-branch or plan.')
  return { lead, reviewers: seatsFor(agents) }
}

/** What the project is like where this task starts, and what it can finish with there. */
export async function placeOf({ goal, workspace }) {
  if (goal === 'plan') {
    const here = await lookAt(workspace)
    // A plan needs none of this. It's for the task after it.
    const inside = here ? null : await lookInside(workspace).catch(() => null)
    return { goal, project: null, repos: null, about: here ?? (inside && { repos: inside }) }
  }
  const [project, remotes] = await Promise.all([lookAt(workspace), remotesOf(workspace)])
  const repos = project ? null : await lookInside(workspace, goal === 'current-branch')
  if (goal === 'current-branch' && project) {
    if (!project.branch) throw new Problem("This project isn't on a branch right now, so there's none to stay on. Switch to one first, or finish with a pull request.")
    Object.assign(project, await remoteFor(workspace, project))
  }
  return {
    // Without a remote there's nowhere to open a pull request, so the branch is the result. In a folder
    // with several repositories, that's settled for each one when it's reviewed.
    goal: goal === 'pr' && !repos && !(project && remotes.length) ? 'branch' : goal,
    project,
    repos
  }
}

// ---- What the agents are told --------------------------------------------------------------------

const ROLES = ['lead', 'reviewer']

/** The panel promises these, so a text can say them anywhere, but can't leave them out. `inside` is for a folder with several repositories, and `here` for the branch that's checked out. */
const RULES = {
  lead: {
    plan: 'This is planning only. Nobody changes project files, creates branches or commits.',
    work: "You make all the changes. Reviewers don't touch the repo.",
    inside:
      "You make all the changes. Reviewers don't touch the repos. This folder isn't a Git repository, but it has several inside. In each one you change, create a branch and open a draft PR, or only the branch if it has no remote. Leave the others alone. One review covers all of them together: give `review` the folder of each one you changed, in the same command.",
    here: "You make all the changes. Reviewers don't touch the repo. Work on the branch we're on, {{branch}}, and don't create another one or switch. Never rewrite commits that were already there. {{#if push}}Commit and push as you go, with exactly this command, so that it goes to the right place: `{{push}}`. If somebody else pushed there too, merge their commits, and never force-push. If the branch has an open PR, keep it up to date, but don't merge it. If it has none, don't open one.{{else}}Commit as you go. This repo has no remote, so there's nothing to push and no PR.{{/if}}",
    hereInside:
      "You make all the changes. Reviewers don't touch the repos. This folder isn't a Git repository, but it has several inside. In each one you change, work on the branch it's on now, and don't create another one or switch. If it isn't on a branch, ask me first. Never rewrite commits that were already there. Commit and push as you go, with exactly this command, so that it goes to the right place: `git push origin refs/heads/<branch>:refs/heads/<branch>`.{{#if others}} In these, use this instead: {{others}}.{{/if}} If there's no remote, just commit as you go. If somebody else pushed there too, merge their commits, and never force-push. If the branch has an open PR, keep it up to date, but don't merge it. If it has none, don't open one. Leave the other repositories alone.{{#if unclear}} Also {{unclear}}: it isn't clear where to push the branch there, so if the task needs it, stop and tell me.{{/if}} One review covers all of them together: give `review` the folder of each one you changed, in the same command."
  },
  reviewer: {
    plan: "This is planning only. Don't change anything in the project.",
    work: "The lead makes all the changes. Don't edit files in the repo, switch branches, commit or push. You can run tests and checks as long as `git status` looks the same afterwards.",
    inside: "The lead makes all the changes. This folder has several Git repositories inside. Don't edit files in any of them, switch branches, commit or push. You can run tests and checks as long as `git status` looks the same afterwards in each one.",
    here: "The lead makes all the changes. The user wants them on the branch we're on, {{branch}}, without a new branch or PR. Review what changed since this task started: what was on the branch before is only context. Don't edit files in the repo, switch branches, commit or push. You can run tests and checks as long as `git status` looks the same afterwards.",
    hereInside:
      "The lead makes all the changes. This folder has several Git repositories inside. The user wants the work on the branch that each one is on now, without new branches or PRs. Review what changed since this task started: what was on a branch before is only context. Don't edit files in any of them, switch branches, commit or push. You can run tests and checks as long as `git status` looks the same afterwards in each one."
  }
}

/** The request can ask for something else than what was chosen, and nobody has to refine it before it starts. */
const OTHER_ENDING = 'If my request asks for another way to finish than these instructions, stop before you change or push anything and ask me, because `review` can only approve this one.'

/** What a role's text can't do without, and what would happen. */
const NEEDED = {
  lead: {
    task: "the lead won't know what you want done",
    rules: "the lead won't know if it can change anything",
    ask: "the lead can't talk to the reviewers",
    review: 'nobody can approve the work'
  },
  reviewer: { task: "the reviewers won't know what you want done", rules: "the reviewers won't know that they can't change anything" }
}

/** The originals don't use all of these, but people's own texts can. */
function valuesFor({ lead, reviewers, goal, project, repos, run, task }) {
  const hasNoRepo = goal !== 'plan' && !project && !repos
  const changesInside = Object.entries(repos ?? {}).flatMap(([repo, project]) => Object.keys(project?.changes ?? {}).map((path) => `${repo}/${path}`))
  return {
    task,
    ask: `node ${quotedHelper()} ask ${run} <file>`,
    review: `node ${quotedHelper()} review ${run}${goal === 'plan' ? ' <plan file>' : repos ? ' <repo folder>...' : ''}`,
    lead_agent: AGENTS[lead],
    reviewer_agent: namesOf(reviewers.map(({ agent }) => agent)),
    reviewer_a_agent: AGENTS[reviewers[0].agent],
    reviewer_b_agent: reviewers.length === 2 ? AGENTS[reviewers[1].agent] : '',
    user_changes: shortList(repos ? changesInside : Object.keys(project?.changes ?? {})),
    one: reviewers.length === 1,
    two: reviewers.length === 2,
    several: Boolean(repos),
    plan: goal === 'plan',
    pull_request: goal === 'pr',
    current_branch: goal === 'current-branch' && !hasNoRepo,
    only_branch: goal === 'branch' || hasNoRepo,
    local_branch: goal === 'branch' && project !== null,
    no_repo: hasNoRepo,
    claude_leads: lead === 'claude',
    codex_leads: lead === 'codex',
    antigravity_leads: lead === 'antigravity'
  }
}

/** What comes from the queue goes first, because the reviewers' text goes on right after the rules. The original for the lead says already what a task ends with. The reviewers' one doesn't, and a person's own text can leave it out. */
const rulesFor = (role, details, isOriginal) =>
  [details.before && [handover(role, details.goal, details.before), isOriginal && role === 'lead' ? '' : endingFor(role, details.goal)].filter(Boolean).join('\n'), limitsFor(role, details), role === 'lead' && canPush(details) && OTHER_ENDING].filter(Boolean).join('\n\n')

/** A plan changes nothing. And without a remote, a request to push or to open a pull request is no reason to stop: the lead hears that there's nowhere to do it. */
const canPush = ({ goal, project, repos }) => goal === 'pr' || (goal === 'current-branch' && Object.values(repos ?? { project }).some((each) => each?.remote || each?.unclear))

/** Which of the rules apply. Without a repository there's no branch to stay on yet. */
function limitsFor(role, { goal, project, repos }) {
  if (goal === 'plan') return RULES[role].plan
  if (goal !== 'current-branch' || !(project || repos)) return RULES[role][repos ? 'inside' : 'work']
  if (!repos) return fill(RULES[role].here, { branch: project.branch, push: project.remote && pushCommand(project) })
  const each = Object.keys(repos).sort().map((repo) => [repo, repos[repo]]).filter(([, project]) => project)
  // All of the others, however many: one that's missing here would be pushed to the wrong place.
  const isUsual = ({ remote, branch }) => pushCommand({ remote, branch }) === `git push origin refs/heads/${branch}:refs/heads/${branch}`
  return fill(RULES[role].hereInside, {
    others: each.filter(([, project]) => project.remote && !isUsual(project)).map(([repo, project]) => `${repo}: \`${pushCommand(project)}\``).join(', '),
    unclear: each.filter(([, { unclear }]) => unclear).map(([repo]) => repo).join(', ')
  })
}

/** Fills in a role's text for each agent that has it, as [{ name, text }]. `other` replaces some of the values. */
function fillFor(role, text, details, other = {}) {
  const { ask, review, ...shared } = valuesFor(details)
  const values = { ...shared, rules: rulesFor(role, details, details.before && text === originalPrompt(role)) }
  if (role === 'lead') return [{ name: 'Lead', text: fill(text, { ...values, ask, review, ...other }).trim() }]
  return details.reviewers.map(({ letter, name, agent }) => ({
    name,
    text: fill(text, {
      ...values,
      // In a text for the reviewers, it's the one who reads it.
      reviewer_agent: AGENTS[agent],
      reviewer_name: values.one ? 'the reviewer' : name,
      reviewer_a: values.two && letter === 'A',
      reviewer_b: values.two && letter === 'B',
      ...other
    }).trim()
  }))
}

const clean = { branch: 'a-branch-with-quite-a-long-name', remote: 'origin', changes: {} }
const changed = { ...clean, changes: { 'notes.txt': '' } }
const inside = { 'my-app': changed }
/** The kinds of task that a text is tried with, as [goal, project, repos]. */
const PLACES = [['plan', null], ['pr', clean], ['pr', changed], ['branch', clean], ['branch', changed], ['branch', null], ['pr', null, inside]]
const PLACES_ON_THIS_BRANCH = [['current-branch', clean], ['current-branch', changed], ['current-branch', null], ['current-branch', null, inside]]

/** Everybody who can work together, as { lead, reviewers }. */
const TEAMS = Object.keys(AGENTS).flatMap((lead) => {
  const others = canReview(lead)
  return [...others.map((agent) => [agent]), ...others.flatMap((A) => others.map((B) => [A, B]))].map((agents) => ({ lead, reviewers: seatsFor(agents) }))
})

/** A person can write anything in their own text. It has to work for every kind of task, not only the next one. */
function check(role, text, teams = TEAMS, places = [...PLACES, ...PLACES_ON_THIS_BRANCH]) {
  if (text.length > LONGEST_TEXT) throw new Problem('This text is too long. It can have 16,000 characters.')
  // Nobody types these, so what's found afterwards was really filled in.
  const marks = Object.fromEntries(Object.keys(NEEDED[role]).map((name) => [name, `\uE000${name}\uE000`]))
  for (const { lead, reviewers } of teams) {
    for (const [goal, project, repos = null] of places) {
      const details = { lead, reviewers, goal, project, repos, run: 'a-name-as-long-as-they-can-be-1a2b', task: 'x' }
      if (!fillFor(role, text, details).every((filled) => fitsInACommand(filled.text))) {
        throw new Problem('This text is too long once every {{word}} in it is filled in.')
      }
      for (const filled of fillFor(role, text, details, marks)) {
        const missing = Object.keys(marks).find((name) => !filled.text.includes(marks[name]))
        if (missing) throw new Problem(`The text needs {{${missing}}} in every case. Without it, ${NEEDED[role][missing]}.`)
      }
    }
  }
}

/** The person's own text for a role, or else the original. A task in the queue keeps the one it was added with, which is null for the original. */
export function textOf(role, own = ownPrompt(role)) {
  return { text: own ?? originalPrompt(role), isOwn: own !== null }
}

/**
 * That text, if it works for this kind of task. A person's own one can be from before version 1.3, when nobody
 * could choose `current-branch`, or from before 1.10, when Antigravity wasn't there. If it doesn't work for
 * that, it still does for everything else.
 */
function usable(role, { text, isOwn }, { lead, reviewers, goal }) {
  if (!isOwn) return text
  const isOnThisBranch = goal === 'current-branch'
  try {
    check(role, text, [{ lead, reviewers }], isOnThisBranch ? PLACES_ON_THIS_BRANCH : PLACES)
  } catch (error) {
    throw new Problem(`There's a problem in your own text for the ${role}${isOnThisBranch ? ' when the work stays on this branch' : ''}. ${error.message} Edit the prompt in the panel.`)
  }
  return text
}

/**
 * Both roles' texts, and what each agent would get with these choices. Opens nothing. A task for the queue brings
 * its own `texts`, and the `place` where it's going to start, as far as anybody knows.
 */
export async function seePrompts(request, { texts = {}, place = placeOf } = {}) {
  const details = { ...settle(request, chosenModels().reviewers), ...(await place(request)), run: 'RUN-NAME', task: '(what you type above)' }
  return ROLES.map((role) => {
    const { text, isOwn } = texts[role] ?? textOf(role)
    const about = { role, text, original: originalPrompt(role), isOwn }
    try {
      return { ...about, results: fillFor(role, usable(role, { text, isOwn }, details), details), problem: '' }
    } catch (error) {
      if (!(error instanceof Problem)) throw error
      return { ...about, results: [], problem: error.message }
    }
  })
}

/** From now on, every new task uses this text. The original text makes it the original again. */
export function changePrompt(role, text) {
  checkPrompt(role, text)
  keepPrompt(role, text)
}

/** Refuses a text that wouldn't work. Returns it as it's kept, or null when it's the original. */
export function checkPrompt(role, text) {
  if (!ROLES.includes(role)) throw new Problem("There's no such prompt.")
  check(role, text)
  return tidy(text) === originalPrompt(role) ? null : tidy(text)
}

/** Whose text the person has changed. */
export const editedPrompts = () => ROLES.filter(hasOwnPrompt)

/** From now on, every new task uses the original texts for these roles again. */
export function resetPrompts(roles) {
  if (!roles.every((role) => ROLES.includes(role))) throw new Problem("There's no such prompt.")
  dropPrompts(roles)
}

/** The first line that says something, cut at a word. */
export function titleOf(task) {
  const line = task.split('\n').map((text) => text.replace(/^[\s#>*-]+/, '').trim()).find(Boolean) ?? 'Untitled'
  if (line.length <= 48) return line
  const cut = line.slice(0, 48)
  return `${cut.slice(0, cut.lastIndexOf(' ') > 24 ? cut.lastIndexOf(' ') : 48)}…`
}
