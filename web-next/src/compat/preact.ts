// React 19 核心适配层：把 web/src 中对 "preact" 的运行时调用无缝映射到 React 19 + react-dom/client。
import {
  cloneElement as reactCloneElement,
  Component,
  createContext,
  createElement,
  Fragment,
  isValidElement,
  type ComponentType,
  type ReactNode,
} from "react";
import { createRoot, type Root } from "react-dom/client";
import { normalizeIntrinsicProps, normalizeSignalChildren, wrapComponent } from "./jsx-runtime.ts";

export type ComponentChildren = ReactNode;
export type FunctionComponent<P = object> = ComponentType<P>;
export type VNode<P extends object = any> = ReturnType<typeof createElement<P>>;

export { Fragment, Component, createContext, isValidElement };

export function cloneElement(element: any, props?: any, ...children: any[]) {
  const normProps =
    element && typeof element.type === "string" && props
      ? normalizeIntrinsicProps(element.type, props)
      : props;
  const normChildren = children.map(normalizeSignalChildren);
  return reactCloneElement(element, normProps, ...normChildren);
}

export function h(type: any, props: any, ...children: any[]) {
  const normalizedType = typeof type === "function" ? wrapComponent(type) : type;
  const normalizedProps =
    typeof type === "string" ? normalizeIntrinsicProps(type, props) : props || {};
  const normalizedChildren = children.map(normalizeSignalChildren);
  return createElement(normalizedType, normalizedProps, ...normalizedChildren);
}

export const createRef = () => ({ current: null as any });
export const options: Record<string, unknown> = {};

const roots = new WeakMap<Element, Root>();

export function render(vnode: ReactNode, parent: Element) {
  let root = roots.get(parent);
  if (vnode == null || vnode === false) {
    if (root) {
      roots.delete(parent);
      const r = root;
      queueMicrotask(() => r.unmount());
    }
    return;
  }
  if (!root) {
    root = createRoot(parent);
    roots.set(parent, root);
  }
  root.render(vnode);
}
