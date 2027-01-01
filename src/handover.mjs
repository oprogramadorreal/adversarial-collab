// What the agents of a task from the queue hear about the task before it. Only facts, and what has to be true in
// the end: which branch this one starts from, where its pull request goes, and what stays as it is. How they do
// it is up to them. It goes in with the rules, which nobody can take out of their own text.

/**
 * `before` is what the run remembers about that: { title, plan, places }. `plan` is the file with its approved
 * plan. Each place is a repository: { repo, from, branch, commit, main, isHere, pullRequest, work }. `from` is
 * `default` or `previous`, `pullRequest` the one of the branch that this starts from, and `work` is where the
 * task before left its commits: { branch, pullRequest, isMerged, isHere }, or null when it was a plan. `isHere` is
 * whether this one starts with them.
 */
export function handover(role, goal, { title, plan, places }) {
  const intro = `This task waited in a queue behind another one, "${title}", which is finished.${plan ? ` Its approved plan is in ${plan}.` : ''}`
  const about = WORDS[goal] ?? WORDS.pr
  const each = places.map((place) => `${place.repo ? `- In ${place.repo}: ` : ''}${about(place, role === 'lead', goal)}`)
  return places.some(({ repo }) => repo) ? [intro, ...each].join('\n') : [intro, ...each].join(' ')
}

/** What has to be there in the end, and when it counts as done. That's what the next task in the queue waits for. */
export const endingFor = (role, goal) => (role === 'lead' ? LEAD_ENDS : REVIEWER_KNOWS)[goal]
const LEAD_ENDS = {
  pr: "What I want in the end is a PR. It's a draft for the review. It's done when `review` has approved your latest commit, the checks pass and the PR is marked ready. Merging is up to me.",
  branch: 'What I want in the end is a branch of its own with the commits. It\'s done when `review` has approved your latest commit. Merging is up to me.',
  'current-branch': "What I want in the end is the commits on that branch. It's done when `review` has approved your latest commit, and the checks pass if the branch has an open PR.",
  plan: "What I want in the end is a plan, in a file outside the repo. It's done when `review` has approved it."
}
const REVIEWER_KNOWS = {
  pr: 'The user wants a PR in the end, which is a draft until the work is approved. An approval counts for exactly the commit that was reviewed.',
  branch: 'The user wants a branch with the commits in the end. An approval counts for exactly the commit that was reviewed.',
  'current-branch': 'The user wants the commits on that branch in the end. An approval counts for exactly the commit that was reviewed.',
  plan: 'The user wants a plan in the end. An approval counts for exactly the text that was reviewed.'
}

const said = (...parts) => parts.filter(Boolean).join(' ')
const named = (branch, pullRequest) => `\`${branch}\`${pullRequest ? ` (PR ${pullRequest})` : ''}`
const at = (commit) => `commit ${/^[0-9a-f]{40}$/.test(commit) ? commit.slice(0, 12) : commit}`

/** Where the work of the task before is, when this one starts from the default branch. */
function whereItsWorkIs({ work, main }, isLead) {
  if (!work) return ''
  if (work.isMerged) return `It has the work of the task before, which was merged${work.pullRequest ? ` with PR ${work.pullRequest}` : ''}.`
  if (work.isHere) return 'It has the work of the task before.'
  return `The work of the task before isn't in there. It's on ${named(work.branch, work.pullRequest)}${work.branch === main ? ' of another repository' : ''}, and ${isLead ? 'you leave that as it is' : 'that has to stay as it is'}.`
}

const WORDS = {
  /** Also for a branch without a pull request. */
  pr(place, isLead, goal) {
    const { from, branch, commit, main, pullRequest, work } = place
    if (from === 'default') {
      return said(isLead ? `Start from the latest \`${branch}\`, ${at(commit)}, which is checked out now.` : `It starts from \`${branch}\`, ${at(commit)}.`, whereItsWorkIs(place, isLead))
    }
    const target = goal === 'pr' && `PR has to go into \`${branch}\`, not into \`${main}\`, so that it shows only ${isLead ? 'your' : 'the new'} work${pullRequest ? ', and say which PR it depends on' : ''}.`
    return said(
      work ? 'It builds on that work.' : 'It builds on the branch that the plan was about.',
      isLead ? `That's ${named(branch, pullRequest)}, ${at(commit)}, which is checked out now. Make your own branch from there.` : `That's ${named(branch, pullRequest)}, ${at(commit)}. What was there before is only context.`,
      target && `${isLead ? 'Your' : 'The'} ${target}`,
      isLead ? `Leave \`${branch}\`${pullRequest ? ' and its PR as they are' : ' as it is'}.` : `\`${branch}\` has to stay as it is.`
    )
  },

  /** Which branch that is, and what's context, is in the rules already. */
  'current-branch'(place, isLead) {
    const { from, branch, commit, pullRequest, work } = place
    const goesInto = pullRequest && `${isLead ? 'Your' : 'The new'} commits go into the same PR, ${pullRequest}.`
    if (from === 'default') return said(`Its branch is the latest \`${branch}\`, ${at(commit)}, and ${isLead ? 'I want' : 'the user wants'} the commits right there.`, whereItsWorkIs(place, isLead), goesInto)
    if (!work) return said(`The plan was about \`${branch}\`, which is at ${at(commit)} now.`, goesInto)
    return said(
      `\`${branch}\` has that work already, up to ${at(commit)}.`,
      goesInto,
      `Its approval doesn't cover ${isLead ? 'yours' : 'them'}.`
    )
  },

  plan(place, isLead) {
    const { from, branch, commit, isHere, pullRequest, work } = place
    return said(
      from === 'default' ? `This plan is about the latest \`${branch}\`, ${at(commit)}.` : `This plan is about ${named(branch, pullRequest)}, ${at(commit)}${work ? ', which has that work' : ''}.`,
      isHere ? "That's what is checked out now." : "Something else is checked out now, so read the project at that commit through Git, and don't switch.",
      from === 'default' && whereItsWorkIs(place, isLead)
    )
  }
}
