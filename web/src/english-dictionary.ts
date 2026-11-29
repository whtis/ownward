declare global {
  interface Window {
    I18N_EN?: Record<string, string>;
    ownwardEnglishDictionary?: Promise<Record<string, string>>;
  }
}

/** 工作台英文首屏和设置搜索共用词典；策略页仍可直接引用这个经典脚本。 */
export function loadEnglishDictionary(): Promise<Record<string, string>> {
  if (window.I18N_EN) return Promise.resolve(window.I18N_EN);
  // boot.js 和 main.js 分开打包，通过 window 共享同一次加载。
  return window.ownwardEnglishDictionary ??= new Promise((resolve) => {
    const script = document.createElement("script");
    script.async = true;
    script.src = "/i18n-en.js";
    const finish = () => {
      script.remove();
      resolve(window.I18N_EN ?? {});
    };
    script.onload = script.onerror = finish;
    document.head.append(script);
  });
}
