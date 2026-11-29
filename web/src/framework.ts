// 框架锚点：只在构建时当第二个入口（src/release/web-build.ts），从不在运行时加载，产出的 framework.js 构建完就删。
//
// 用途：把 preact / hooks / signals 拆成单独一个 chunk。Bun 的 --splitting 没有 manualChunks，它按「哪些入口用到这个模块」分块：
// 只有 main.tsx 用到的模块留在 main.js；被 main.tsx 和这里同时用到的，单独落进一个共享 chunk-<hash>.js。
// 框架几乎不随发版变，内容哈希命名 + immutable 缓存后，每次升级浏览器只需重下业务代码。
// 新加运行时依赖（devDependencies 里打进前端的那种）也在这里列一行。
export * from "preact";
export * from "preact/hooks";
export * from "preact/jsx-runtime";
export * from "@preact/signals";
