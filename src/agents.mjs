// The agents this works with, and who can review whom. The panel uses it too, so there's nothing from Node in here.

/** By the ID that Orca uses. The first ones are the usual choice. */
export const AGENTS = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }
const ALL = Object.keys(AGENTS)

/** Never the lead, also with another model: a second opinion has to come from another agent. */
export const canReview = (lead, agents = ALL) => ALL.filter((agent) => agent !== lead && agents.includes(agent))

/**
 * The agents for reviewers A and B. What a person picked stays as long as that agent is there and doesn't lead.
 * If nobody else is there, it's one that isn't, and then starting a task says so.
 */
export function reviewersFor(lead, picked, agents = ALL) {
  const others = canReview(lead, agents)
  const [usual] = [...others, ...canReview(lead)]
  return ['A', 'B'].map((letter) => (others.includes(picked?.[letter]) ? picked[letter] : usual))
}

/** Who can be chosen, from what Orca can start. With fewer than two there's no team, so then it's also the usual ones. */
export function agentsToOffer(installed) {
  const found = ALL.filter((agent) => installed.includes(agent))
  return found.length > 1 ? found : ALL.filter((agent) => found.includes(agent) || ['claude', 'codex'].includes(agent))
}

/** "Claude Code and Codex", each one once. */
export const namesOf = (agents) => [...new Set(agents)].map((agent) => AGENTS[agent]).join(' and ')
