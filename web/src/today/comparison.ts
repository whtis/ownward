export type OpenTask = (button: HTMLButtonElement, id: string, drawer?: "changes") => void;
export type CompareProps = { open: boolean; backId?: string; openTask: OpenTask };
export type Side = {
  provider: string;
  state: "starting" | "running" | "waiting" | "failed" | "unknown" | "done";
  taskId?: string;
  error?: string;
  branch?: string;
  elapsedMs?: number;
  checkStatus: "pending" | "passed" | "failed" | "unknown";
  checkDetail?: string;
  files?: string[];
  fileCount?: number;
  added?: number;
  removed?: number;
  tokens?: number;
  costUsd?: number;
  revision?: string;
};
export type Comparison = {
  id: string; dir: string; prompt: string; base: string; check: string; createdAt: number;
  pickedTaskId?: string; pickedAt?: number; sides: Side[];
};
export type Comparisons = { ok: boolean; providers: string[]; blocked: string; checks: string[]; items: Comparison[] };

export function canChoose(item: Comparison, side: Side) {
  return !item.pickedTaskId && side.state === "done" && !!side.taskId && !!side.revision;
}
