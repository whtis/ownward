// React 19 Signals 统一出口：从 @preact/signals-react 与 /runtime 导出，确保全局只有唯一一份 signals-core 实例。
export {
  action,
  batch,
  computed,
  createModel,
  effect,
  type ReadonlySignal,
  Signal,
  signal,
  untracked,
  useComputed,
  useSignal,
  useSignalEffect,
} from "@preact/signals-react";
export { useSignals } from "@preact/signals-react/runtime";
