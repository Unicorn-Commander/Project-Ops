// The backend stores `alternatives` as nullable JSON, and a proposal ruled
// without a routing pass has none. The triage page reads `.length` on it for
// every card, so a single such row took the whole page down ("Something went
// wrong"). Normalize at the API boundary so every consumer sees an array.

type WithAlternatives = { alternatives?: unknown };

export function normalizeProposal<T extends WithAlternatives>(
  proposal: T
): T & { alternatives: unknown[] } {
  return {
    ...proposal,
    alternatives: Array.isArray(proposal.alternatives) ? proposal.alternatives : [],
  };
}

export function normalizeProposals<T extends WithAlternatives>(
  proposals: T[] | null | undefined
): Array<T & { alternatives: unknown[] }> {
  return Array.isArray(proposals) ? proposals.map(normalizeProposal) : [];
}
