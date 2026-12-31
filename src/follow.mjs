// What a task in the queue can wait for and start from. That depends on what the task before it finishes with.
// The panel uses it too, so there's nothing from Node in here.

/** Only what has a pull request can be merged. A task finishes with a `branch` when its project has no remote. */
export const canBeMerged = (goal) => ['pr', 'current-branch'].includes(goal)

/**
 * Only a branch that a task made for itself, because one that was there before is the user's. And not before a
 * plan: that one switches nothing, so the branch would still be checked out.
 */
export const canBeDeleted = (goalBefore, goal) => goalBefore === 'pr' && goal !== 'plan'

/**
 * These choices, or the nearest ones that make sense for a task with this `goal` after one with `goalBefore`.
 * `when` is `finished` or `merged`, and `from` is `default` or `previous`, the branch of the task before.
 * After a merge its work is in the default branch, so that's the only place to start from.
 */
export function fitting({ when, from, merge, deleteBranch }, goalBefore, goal) {
  const isMerged = when === 'merged' && canBeMerged(goalBefore)
  return {
    when: isMerged ? 'merged' : 'finished',
    from: isMerged || from !== 'previous' ? 'default' : 'previous',
    merge: isMerged && Boolean(merge),
    deleteBranch: isMerged && canBeDeleted(goalBefore, goal) && Boolean(deleteBranch)
  }
}

/** Whether these choices are about the task before, and not only about when it's over. Then they don't fit just any other one. */
export const isAboutTheOneBefore = ({ when, from }) => when === 'merged' || from === 'previous'
