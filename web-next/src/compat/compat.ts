// React 19 Compat 映射层：透传标准 react API + react-dom createPortal。
import { useSignals } from "@preact/signals-react/runtime";
import {
  Children,
  Component,
  createContext,
  createRef,
  forwardRef as reactForwardRef,
  Fragment,
  isValidElement,
  lazy,
  memo as reactMemo,
  PureComponent,
  StrictMode,
  Suspense,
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
  version,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { wrapComponent } from "./jsx-runtime.ts";
import { cloneElement, h as createElement, render } from "./preact.ts";

export function memo<T>(Comp: T, areEqual?: (prev: any, next: any) => boolean): T {
  return reactMemo(wrapComponent(Comp), areEqual) as unknown as T;
}

export function forwardRef<T, P = object>(renderFn: (props: P, ref: any) => any) {
  const name = (renderFn as any).displayName || renderFn.name || "ForwardRef";
  return reactForwardRef<T, P>(function SignalsForwardRef(props, ref) {
    const store = useSignals(1, name);
    try {
      return renderFn(props as P, ref);
    } finally {
      store.f();
    }
  });
}

export {
  Children,
  cloneElement,
  Component,
  createContext,
  createElement,
  createPortal,
  createRef,
  flushSync,
  Fragment,
  isValidElement,
  lazy,
  PureComponent,
  render,
  StrictMode,
  Suspense,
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
  version,
};
