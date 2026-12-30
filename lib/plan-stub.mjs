// The ask CLI has no plan store: the judge works from your question, options, findings and task file.
import { stateDir } from './store.mjs';

export const defaultRoot = () => stateDir();
export function locate() { throw new Error('no plan store'); }
export const listSteps = () => [];
export const sectionText = () => '';
