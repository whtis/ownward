// Web、Android 和 iOS 逐字共用这份用例，覆盖路径、引号内口令、私钥、授权头及短串误判。
import { readFileSync } from "node:fs";
const cases = JSON.parse(readFileSync(new URL("./share-redact-cases.json", import.meta.url), "utf8")) as {
  exact: [string, string][];
  sentence: { input: string; mustHide: string[]; mustKeep: string[] };
};

export const REDACT_EXACT = cases.exact;
export const REDACT_SENTENCE = cases.sentence;
