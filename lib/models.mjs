// Model ids. STOP_JUDGE_MODEL picks the judge model, STOP_JUDGE_GRADE_MODEL the grader.
export const LATEST_MODEL_IDS = {
  opus: process.env.STOP_JUDGE_MODEL || 'claude-opus-5-6',
  haiku: process.env.STOP_JUDGE_GRADE_MODEL || 'claude-haiku-5-5',
};
