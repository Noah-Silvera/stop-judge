// What kind of session a name is. The sweep treats follow-up and slice sessions differently.

export const FOLLOWUP_PREFIX = 'followup-human-';
export const SLICE_PREFIX = 'slice-';

const AUTONOMOUS_TYPES = new Set(['planner', 'executor']);

// -> 'followup' | 'slice' | 'autonomous' | 'interactive' | 'oneshot'
// Name wins for followup/slice (a follow-up is an executor, and a typeless recovery has no type at all).
export function classifySession({ name, entry } = {}) {
  const n = typeof name === 'string' ? name : '';
  if (n.startsWith(FOLLOWUP_PREFIX)) return 'followup';
  if (n.startsWith(SLICE_PREFIX)) return 'slice';
  if (entry?.oneShot === true || entry?.sessionType === 'oneshot') return 'oneshot';
  if (AUTONOMOUS_TYPES.has(entry?.sessionType)) return 'autonomous';
  return 'interactive';
}

export const isFollowupSession = (name) => classifySession({ name }) === 'followup';
