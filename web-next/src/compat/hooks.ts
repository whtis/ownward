// React 19 Hooks 映射层：100% 透传标准 React 19 Hooks，并为 useErrorBoundary 提供真实 React Component 错误捕获边界。
import {
  Component,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useDebugValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";

export {
  useCallback,
  useContext,
  useDebugValue,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
};

export interface ActiveBoundaryHook {
  onError: (err: unknown) => void;
  resetKey: number;
  active: boolean;
}

let currentBoundaryHook: ActiveBoundaryHook | null = null;
export function consumeActiveBoundaryHook(): ActiveBoundaryHook | null {
  const h = currentBoundaryHook;
  currentBoundaryHook = null;
  return h;
}

export class CompatErrorBoundary extends Component<
  { hook: ActiveBoundaryHook; children?: ReactNode },
  { hasError: boolean; resetKey: number }
> {
  override state = { hasError: false, resetKey: this.props.hook.resetKey };

  static getDerivedStateFromProps(
    props: { hook: ActiveBoundaryHook },
    state: { hasError: boolean; resetKey: number },
  ) {
    if (props.hook.resetKey !== state.resetKey) {
      return { hasError: false, resetKey: props.hook.resetKey };
    }
    return null;
  }

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  override componentDidCatch(error: unknown) {
    this.props.hook.onError(error);
  }

  override render() {
    if (this.state.hasError && this.props.hook.active) return null;
    return this.props.children ?? null;
  }
}

export function wrapWithBoundaryIfNeeded(node: any, hook: ActiveBoundaryHook | null): any {
  if (!hook) return node;
  return createElement(CompatErrorBoundary, { hook }, node);
}

export function useErrorBoundary(cb?: (err: unknown) => void): [unknown, () => void] {
  const [err, setErr] = useState<unknown>(null);
  const [resetKey, setResetKey] = useState(0);
  const cbRef = useRef(cb);
  cbRef.current = cb;
  currentBoundaryHook = {
    resetKey,
    active: err == null,
    onError: (caught) => {
      setErr(caught);
      cbRef.current?.(caught);
    },
  };
  return [
    err,
    () => {
      setErr(null);
      setResetKey((k) => k + 1);
    },
  ];
}
