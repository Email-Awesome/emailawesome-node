export interface WorkflowPin {
  action?: string;
  unrecognised?: string;
  sha?: string | undefined;
  unpinnedRef?: string;
  version?: string | undefined;
  workflow: string;
}
export interface LockRow {
  action: string;
  sha: string;
  version: string;
  workflows: string[];
}
export function parseWorkflowPins(workflows: { name: string; text: string }[]): WorkflowPin[];
export function parseLockTable(markdown: string): LockRow[];
export function compareActionsLock(pins: WorkflowPin[], rows: LockRow[]): string[];
export function readWorkflows(dir: string): { name: string; text: string }[];
export function checkRepo(root: string): string[];
