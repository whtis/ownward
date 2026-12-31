// React 19 JSX + Signals 运行时桥接：
// 1) 所有函数组件自动包裹 @preact/signals-react/runtime 的 useSignals(1)，使 signal.value 细粒度触发 React 19 Fiber 重绘；
// 2) 原生 DOM / SVG 标签属性自动归一化为 React 19 标准属性（class -> className、字符串 style -> 对象、受控表单 onInput -> onChange 等）。
import { Signal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Fragment, jsx as reactJsx, jsxs as reactJsxs } from "react/jsx-runtime";
import { consumeActiveBoundaryHook, wrapWithBoundaryIfNeeded } from "./hooks.ts";

const ATTR_MAP: Record<string, string> = {
  for: "htmlFor",
  tabindex: "tabIndex",
  autofocus: "autoFocus",
  readonly: "readOnly",
  maxlength: "maxLength",
  minlength: "minLength",
  colspan: "colSpan",
  rowspan: "rowSpan",
  autocomplete: "autoComplete",
  spellcheck: "spellCheck",
  inputmode: "inputMode",
  enterkeyhint: "enterKeyHint",
  srcset: "srcSet",
  srcdoc: "srcDoc",
  crossorigin: "crossOrigin",
  referrerpolicy: "referrerPolicy",
  allowfullscreen: "allowFullScreen",
  frameborder: "frameBorder",
  fetchpriority: "fetchPriority",
  playsinline: "playsInline",
  novalidate: "noValidate",
  formnovalidate: "formNoValidate",
  nomodule: "noModule",
  usemap: "useMap",
  datetime: "dateTime",
  enctype: "encType",
  "accept-charset": "acceptCharset",
  "http-equiv": "httpEquiv",
  charset: "charSet",
  accesskey: "accessKey",
  contenteditable: "contentEditable",
  "xlink:href": "xlinkHref",
  "xml:space": "xmlSpace",
  "xml:lang": "xmlLang",
  onDblClick: "onDoubleClick",
  onFocusIn: "onFocus",
  onFocusOut: "onBlur",
  "stroke-width": "strokeWidth",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "stroke-dasharray": "strokeDasharray",
  "stroke-dashoffset": "strokeDashoffset",
  "stroke-miterlimit": "strokeMiterlimit",
  "stroke-opacity": "strokeOpacity",
  "fill-rule": "fillRule",
  "fill-opacity": "fillOpacity",
  "clip-rule": "clipRule",
  "clip-path": "clipPath",
  "text-anchor": "textAnchor",
  "dominant-baseline": "dominantBaseline",
  "alignment-baseline": "alignmentBaseline",
  "baseline-shift": "baselineShift",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  "flood-color": "floodColor",
  "flood-opacity": "floodOpacity",
  "lighting-color": "lightingColor",
  "color-interpolation": "colorInterpolation",
  "color-interpolation-filters": "colorInterpolationFilters",
  "vector-effect": "vectorEffect",
  "pointer-events": "pointerEvents",
  "shape-rendering": "shapeRendering",
  "text-rendering": "textRendering",
  "image-rendering": "imageRendering",
  "paint-order": "paintOrder",
  "marker-start": "markerStart",
  "marker-mid": "markerMid",
  "marker-end": "markerEnd",
  "font-size": "fontSize",
  "font-family": "fontFamily",
  "font-weight": "fontWeight",
  "font-style": "fontStyle",
  "letter-spacing": "letterSpacing",
  "word-spacing": "wordSpacing",
  "text-decoration": "textDecoration",
};

export function parseCssText(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  let depth = 0;
  let quote = "";
  let start = 0;
  const pushDecl = (raw: string) => {
    const decl = raw.trim();
    if (!decl) return;
    const colon = decl.indexOf(":");
    if (colon <= 0) return;
    const rawKey = decl.slice(0, colon).trim();
    const val = decl.slice(colon + 1).trim();
    if (!rawKey || !val) return;
    if (rawKey.startsWith("--")) {
      out[rawKey] = val;
    } else {
      const camel = rawKey.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      out[camel] = val;
    }
  };
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]!;
    if (quote) {
      if (ch === quote && css[i - 1] !== "\\") quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
    } else if (ch === ";" && depth === 0) {
      pushDecl(css.slice(start, i));
      start = i + 1;
    }
  }
  pushDecl(css.slice(start));
  return out;
}

const wrappedEventHandlers = new WeakMap<Function, Function>();

export function wrapDomEventHandler<T extends Function>(fn: T): T {
  let wrapped = wrappedEventHandlers.get(fn);
  if (wrapped) return wrapped as T;
  wrapped = function (this: unknown, e: any, ...rest: any[]) {
    if (e && typeof e === "object" && "nativeEvent" in e && e.nativeEvent) {
      if (e.isComposing === undefined && "isComposing" in e.nativeEvent) {
        try {
          e.isComposing = e.nativeEvent.isComposing;
        } catch { /* ignore readonly */ }
      }
    }
    return fn.call(this, e, ...rest);
  };
  wrappedEventHandlers.set(fn, wrapped);
  return wrapped as T;
}

function SignalValue({ data }: { data: Signal<any> }) {
  const store = useSignals(1, "SignalValue");
  try {
    const val = data.value;
    return val instanceof Signal ? val.value : val;
  } finally {
    store.f();
  }
}

export function normalizeSignalChildren(children: any): any {
  if (children instanceof Signal) {
    return (reactJsx as any)(SignalValue, { data: children });
  }
  if (Array.isArray(children)) {
    let changed = false;
    const next = children.map((child) => {
      const norm = normalizeSignalChildren(child);
      if (norm !== child) changed = true;
      return norm;
    });
    return changed ? next : children;
  }
  return children;
}

export function normalizeIntrinsicProps(
  tag: string,
  rawProps: Record<string, any> | null | undefined,
): Record<string, any> {
  if (!rawProps) return {};
  const out: Record<string, any> = {};
  let cls = "";
  for (const k of Object.keys(rawProps)) {
    let v = rawProps[k];
    if (k === "children") {
      out.children = normalizeSignalChildren(v);
      continue;
    }
    if (v instanceof Signal) {
      v = v.value;
    }
    if (k === "class" || k === "className") {
      if (v) cls = cls ? `${cls} ${String(v)}` : String(v);
      continue;
    }
    if (k === "translate" && typeof v === "boolean") {
      v = v ? "yes" : "no";
    }
    const mapped = ATTR_MAP[k] || k;
    if (/^on[A-Z]/.test(mapped) && typeof v === "function") {
      v = wrapDomEventHandler(v);
    }
    out[mapped] = v;
  }
  if (cls) out.className = cls;
  if (typeof out.style === "string") {
    out.style = parseCssText(out.style);
  }
  if (tag === "input" || tag === "textarea" || tag === "select") {
    if (out.value === null) out.value = "";
    const isControlled = out.value !== undefined || out.checked !== undefined;
    if (isControlled && !out.onChange) {
      if (out.onInput) {
        out.onChange = out.onInput;
        delete out.onInput;
      } else if (!out.readOnly && !out.disabled) {
        out.readOnly = true;
      }
    }
  }
  return out;
}

const wrappedComponents = new WeakMap<Function, Function>();

export function wrapComponent(Comp: any): any {
  if (typeof Comp !== "function") return Comp;
  if (Comp.__isSignalsWrapped || Comp.prototype?.isReactComponent) return Comp;
  let wrapped = wrappedComponents.get(Comp);
  if (wrapped) return wrapped;

  const name = Comp.displayName || Comp.name || "Component";
  const SignalsReactWrapper = function (props: any) {
    const store = useSignals(1, name);
    consumeActiveBoundaryHook();
    try {
      const res = Comp(props);
      const hook = consumeActiveBoundaryHook();
      const unwrapped = res instanceof Signal ? res.value : res;
      return wrapWithBoundaryIfNeeded(unwrapped, hook);
    } catch (err) {
      consumeActiveBoundaryHook();
      throw err;
    } finally {
      store.f();
    }
  };
  (SignalsReactWrapper as any).__isSignalsWrapped = true;
  SignalsReactWrapper.displayName = name;
  for (const key of Object.keys(Comp)) {
    try {
      (SignalsReactWrapper as any)[key] = Comp[key];
    } catch { /* readonly static */ }
  }
  wrappedComponents.set(Comp, SignalsReactWrapper);
  return SignalsReactWrapper;
}

function normalizeComponentProps(props: any): any {
  if (!props || !("children" in props)) return props;
  const nextChildren = normalizeSignalChildren(props.children);
  return nextChildren === props.children ? props : { ...props, children: nextChildren };
}

export function jsx(type: any, props: any, key?: any) {
  const rJsx = reactJsx as (t: any, p: any, k?: any) => any;
  if (typeof type === "string") {
    return rJsx(type, normalizeIntrinsicProps(type, props), key);
  }
  if (typeof type === "function") {
    return rJsx(wrapComponent(type), normalizeComponentProps(props), key);
  }
  return rJsx(type, normalizeComponentProps(props), key);
}

export function jsxs(type: any, props: any, key?: any) {
  const rJsxs = reactJsxs as (t: any, p: any, k?: any) => any;
  if (typeof type === "string") {
    return rJsxs(type, normalizeIntrinsicProps(type, props), key);
  }
  if (typeof type === "function") {
    return rJsxs(wrapComponent(type), normalizeComponentProps(props), key);
  }
  return rJsxs(type, normalizeComponentProps(props), key);
}

export function jsxDEV(type: any, props: any, key?: any, isStaticChildren?: boolean) {
  return isStaticChildren ? jsxs(type, props, key) : jsx(type, props, key);
}
export { Fragment };
