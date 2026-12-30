// bun run build:web && bun scripts/shared-pages-smoke.ts
// 真 Chrome 验收三张主机只读共享页（额度说明 + 模型能力详情 + 会话分叉说明）：
// 单次工作台加载，不刷新顶层文档完成 0 → A → A+B → 0、bad/off 降级、old/v2 隐藏入口与零业务写入。
import assert from "node:assert/strict";
import { launchCdp, type Cdp } from "./cdp.ts";
import { sharedInfoFixture } from "./shared-pages-fixture.ts";

async function until(cdp: Cdp, expression: string) {
  for (let i = 0; i < 120; i++) {
    if (await cdp.ev(expression)) return;
    await Bun.sleep(50);
  }
  throw Error(`timeout: ${expression} ${cdp.takeErrors()}`);
}

const etpTrigger = "document.querySelector('.nx-etp-trigger')";
const capBtn = "document.querySelector('[data-act=model-capabilities]')";
const capFrame = "document.querySelector('iframe[data-host-info=\"model-capabilities\"]')";
const capBack = "document.querySelector('[data-act=model-capabilities-back]')";

const quotaTrigger = "document.querySelector('.nx-composer-quota')";
const quotaBtn = "document.querySelector('[data-act=quota-guide]')";
const quotaFrame = "document.querySelector('iframe[data-host-info=\"quota-guide\"]')";
const quotaBack = "document.querySelector('[data-act=quota-guide-back]')";

const forkTrigger = "document.querySelector('[data-act=fork]')";
const forkBtn = "document.querySelector('[data-act=fork-guide]')";
const forkFrame = "document.querySelector('iframe[data-host-info=\"fork-guide\"]')";
const forkBack = "document.querySelector('[data-act=fork-guide-back]')";

let rev = "0";
const { server, writes } = sharedInfoFixture(() => rev);
const cdp = await launchCdp({ lang: "zh-CN" });

try {
  for (const width of [1280, 375, 320]) {
    rev = "0";
    const height = width === 320 ? 568 : 800;
    await cdp.open(server.url.origin + "/?tab=work&item=assistant", { width, height, waitMs: 500 });
    await until(cdp, `${etpTrigger}?.innerText.includes('GPT Test')`);
    const timeOrigin = await cdp.ev("performance.timeOrigin");

    // 1. 模型能力详情：0 → A → A+B → 0，bad / off 降级
    await cdp.ev(`${etpTrigger}.click()`);
    await until(cdp, capBtn);
    for (rev of ["0", "1", "2", "0", "bad", "off", "0"]) {
      await cdp.ev(`${capBtn}.click()`);
      if (rev === "bad" || rev === "off") {
        await until(cdp, "document.querySelector('.nx-etp-pop [role=status]')?.innerText.includes('不可用')");
        assert.equal(await cdp.ev(capFrame), null);
      } else {
        await until(cdp, `${capFrame}?.contentDocument?.querySelector('main h1')`);
        const res = await cdp.ev<{ text: string; valid: boolean }>(`(() => {
          const f = ${capFrame}, doc = f.contentDocument, r = f.getBoundingClientRect();
          return {
            text: doc.body.innerText,
            valid: f.sandbox.value === 'allow-same-origin'
              && !doc.querySelector('script, a, input, form, iframe, img')
              && doc.documentElement.scrollWidth <= f.clientWidth + 1
              && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
          };
        })()`);
        assert(res.valid, `model-capabilities layout or sandbox failed at ${width}`);
        assert(res.text.includes("Codex 模型能力详情"), "missing capability title");
        assert.equal(res.text.includes(" · A"), rev !== "0");
        assert.equal(res.text.includes("Preview B"), rev === "2");
        assert.equal(await cdp.ev("performance.timeOrigin"), timeOrigin);
      }
      await cdp.ev(`${capBack}.click()`);
      await until(cdp, capBtn);
    }
    // 关闭引擎弹层
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
    await until(cdp, "!document.querySelector('.nx-etp-pop')");

    // 2. 额度说明：0 → A → A+B → 0，bad / off 降级
    await until(cdp, `${quotaTrigger}?.innerText.includes('71%')`);
    await cdp.ev(`${quotaTrigger}.click()`);
    await until(cdp, quotaBtn);
    for (rev of ["0", "1", "2", "0", "bad", "off", "0"]) {
      await cdp.ev(`${quotaBtn}.click()`);
      if (rev === "bad" || rev === "off") {
        await until(cdp, "document.querySelector('.nx-quota-pop [role=status]')?.innerText.includes('不可用')");
        assert.equal(await cdp.ev(quotaFrame), null);
      } else {
        await until(cdp, `${quotaFrame}?.contentDocument?.querySelector('main h1')`);
        const res = await cdp.ev<{ text: string; valid: boolean; debug: unknown }>(`(() => {
          const f = ${quotaFrame}, doc = f.contentDocument, r = f.getBoundingClientRect();
          const sw = doc.documentElement.scrollWidth, cw = f.clientWidth;
          return {
            text: doc.body.innerText,
            debug: { sandbox: f.sandbox.value, badTags: !!doc.querySelector('script, a, input, form, iframe, img'), sw, cw, r: { top: r.top, left: r.left, bottom: r.bottom, right: r.right }, innerWidth, innerHeight },
            valid: f.sandbox.value === 'allow-same-origin'
              && !doc.querySelector('script, a, input, form, iframe, img')
              && sw <= cw + 1
              && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
          };
        })()`);
        assert(res.valid, `quota-guide layout or sandbox failed at ${width}: ${JSON.stringify(res.debug)}`);
        assert(res.text.includes("Codex 额度说明"), "missing quota title");
        assert.equal(res.text.includes(" · A"), rev !== "0");
        assert.equal(res.text.includes("Preview B"), rev === "2");
        assert.equal(await cdp.ev("performance.timeOrigin"), timeOrigin);
      }
      await cdp.ev(`${quotaBack}.click()`);
      await until(cdp, quotaBtn);
    }

    // 3. 会话分叉说明：0 → A → A+B → 0，bad / off 降级
    rev = "0";
    await cdp.open(server.url.origin + "/?tab=work&item=pilot-task&drawer=task", { width, height, waitMs: 500 });
    await until(cdp, forkTrigger);
    const taskOrigin = await cdp.ev("performance.timeOrigin");
    await cdp.ev(`${forkTrigger}.click()`);
    await until(cdp, forkBtn);
    for (rev of ["0", "1", "2", "0", "bad", "off", "0"]) {
      await cdp.ev(`${forkBtn}.click()`);
      if (rev === "bad" || rev === "off") {
        await until(cdp, "document.querySelector('.nx-fork-confirm [role=status]')?.innerText.includes('不可用')");
        assert.equal(await cdp.ev(forkFrame), null);
      } else {
        await until(cdp, `${forkFrame}?.contentDocument?.querySelector('main h1')`);
        const res = await cdp.ev<{ text: string; valid: boolean; debug: unknown }>(`(() => {
          const f = ${forkFrame}, doc = f.contentDocument;
          f.scrollIntoView({ block: 'nearest' });
          const r = f.getBoundingClientRect();
          const sw = doc.documentElement.scrollWidth, cw = f.clientWidth;
          return {
            text: doc.body.innerText,
            debug: { sandbox: f.sandbox.value, badTags: !!doc.querySelector('script, a, input, form, iframe, img'), sw, cw, r: { top: r.top, left: r.left, bottom: r.bottom, right: r.right }, innerWidth, innerHeight },
            valid: f.sandbox.value === 'allow-same-origin'
              && !doc.querySelector('script, a, input, form, iframe, img')
              && sw <= cw + 1
              && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
          };
        })()`);
        assert(res.valid, `fork-guide layout or sandbox failed at ${width}: ${JSON.stringify(res.debug)}`);
        assert(res.text.includes("Codex 会话分叉说明"), "missing fork guide title");
        assert.equal(res.text.includes(" · A"), rev !== "0");
        assert.equal(res.text.includes("Preview B"), rev === "2");
        assert.equal(await cdp.ev("performance.timeOrigin"), taskOrigin);
      }
      await cdp.ev(`${forkBack}.click()`);
      await until(cdp, forkBtn);
    }

    assert.deepEqual(cdp.takeExceptions(), []);
    console.log(`PASS ${width}×${height}: model-capabilities, quota-guide & fork-guide (0 → A → A+B → 0, bad/off fallback)`);
  }

  // 4. 旧主机与不支持版本隐藏入口，不请求只读详情页
  for (rev of ["old", "unsupported"]) {
    await cdp.open(server.url.origin + "/?tab=work&item=assistant", { waitMs: 500 });
    await until(cdp, `${etpTrigger}?.innerText.includes('GPT Test')`);
    await cdp.ev(`${etpTrigger}.click()`);
    await until(cdp, "document.querySelectorAll('.nx-etp-model').length === 2");
    assert.equal(await cdp.ev(capBtn), null);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
    await until(cdp, "!document.querySelector('.nx-etp-pop')");
    await until(cdp, `${quotaTrigger}?.innerText.includes('71%')`);
    await cdp.ev(`${quotaTrigger}.click()`);
    await until(cdp, "document.querySelector('.nx-quota-pop')");
    assert.equal(await cdp.ev(quotaBtn), null);

    await cdp.open(server.url.origin + "/?tab=work&item=pilot-task&drawer=task", { waitMs: 500 });
    await until(cdp, forkTrigger);
    await cdp.ev(`${forkTrigger}.click()`);
    await until(cdp, "document.querySelector('.nx-fork-confirm')");
    assert.equal(await cdp.ev(forkBtn), null);
  }
  assert.deepEqual(writes, []);
  console.log("PASS old/v2: original quota & model pickers only, zero business writes");
} finally {
  server.stop(true);
  await cdp.close();
}
