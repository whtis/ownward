// bun run build:web && bun scripts/draft-model-smoke.ts
// 一个 Chrome、一次工作台加载。每版都重新从当前主机取页，最后用真实鼠标事件回填草稿。
import assert from "node:assert/strict";
import { launchCdp, type Cdp } from "./cdp.ts";
import { draftFixture } from "./draft-model-fixture.ts";

async function until(cdp: Cdp, expression: string) {
  for (let i = 0; i < 100; i++) {
    if (await cdp.ev(expression)) return;
    await Bun.sleep(50);
  }
  throw Error(`timeout: ${expression} ${cdp.takeErrors()}`);
}

const trigger = "document.querySelector('.nx-etp-trigger')";
const compare = "document.querySelector('[data-act=compare-models]')";
const frame = "document.querySelector('.nx-etp-pop iframe')";
const back = "document.querySelector('.nx-etp-pop button')";
let rev = "0";
const { server, writes } = draftFixture(() => rev);
const cdp = await launchCdp({ lang: "zh-CN" });
try {
  for (const width of [1280, 375, 320]) {
    rev = "0";
    const height = width === 320 ? 568 : 800;
    await cdp.open(server.url.origin + "/?tab=work&item=assistant", { width, height, waitMs: 450 });
    await until(cdp, trigger + "?.innerText.includes('GPT Test')");
    await cdp.ev(trigger + ".click()");
    await until(cdp, compare);
    const timeOrigin = await cdp.ev("performance.timeOrigin");
    for (rev of ["0", "1", "2", "0", "bad", "off", "0"]) {
      await cdp.ev(compare + ".click()");
      if (rev === "bad" || rev === "off") {
        await until(cdp, "document.querySelector('.nx-etp-pop [role=status]')?.innerText.includes('不可用')");
        assert.equal(await cdp.ev(frame), null);
      } else {
        await until(cdp, frame + "?.contentDocument?.querySelector('a[data-pick]')");
        const result = await cdp.ev<{ text: string; valid: boolean }>(`(() => {
          const frame = ${frame}, doc = frame.contentDocument, r = frame.getBoundingClientRect();
          return { text: doc.body.innerText, valid:
            frame.sandbox.value === 'allow-same-origin' && !doc.querySelector('script, input, [href], form, iframe') &&
            doc.querySelectorAll('a').length === 2 && [...doc.querySelectorAll('a')].every(a => a.offsetHeight >= 44) &&
            doc.documentElement.scrollWidth <= frame.clientWidth + 1 && r.top >= 0 && r.left >= 0 &&
            r.bottom <= innerHeight && r.right <= innerWidth };
        })()`);
        assert(result.valid, `layout or sandbox at ${width}`);
        assert.equal(result.text.includes(" · A"), rev !== "0");
        assert.equal(result.text.includes("Preview B"), rev === "2");
        assert.equal(await cdp.ev("performance.timeOrigin"), timeOrigin);
      }
      await cdp.ev(back + ".click()");
      await until(cdp, compare);
    }
    await cdp.ev(compare + ".click()");
    await until(cdp, frame + "?.contentDocument?.querySelector('a[data-pick]')");
    const point = await cdp.ev<{ x: number; y: number }>(`(() => {
      const f = ${frame}, a = f.contentDocument.querySelector('[data-pick=gpt-mini]');
      a.scrollIntoView({block:'center'}); a.click();
      const r = f.getBoundingClientRect(), p = a.getBoundingClientRect();
      return { x: r.left + p.left + 20, y: r.top + p.top + 20 };
    })()`);
    assert(await cdp.ev(frame + "?.isConnected"), "synthetic event must not select");
    for (const type of ["mousePressed", "mouseReleased"])
      await cdp.send("Input.dispatchMouseEvent", { type, button: "left", clickCount: 1, ...point });
    await until(cdp, trigger + "?.innerText.includes('GPT Mini') && !document.querySelector('.nx-etp-pop')");
    assert(await cdp.ev(trigger + ".innerText.includes('low')"));
    assert.deepEqual(cdp.takeExceptions(), []);
    console.log(`PASS ${width}×${height}: 0 → A → A+B → 0, bad/off fallback, trusted pick → GPT Mini/low`);
  }
  for (rev of ["old", "unsupported"]) {
    await cdp.open(server.url.origin + "/?tab=work&item=assistant", { waitMs: 450 });
    await until(cdp, trigger + "?.innerText.includes('GPT Test')");
    await cdp.ev(trigger + ".click()");
    await until(cdp, "document.querySelectorAll('.nx-etp-model').length === 2");
    assert.equal(await cdp.ev(compare), null);
  }
  assert.deepEqual(writes, []);
  console.log("PASS old/v2: original picker only, no config or message writes");
} finally {
  server.stop(true);
  await cdp.close();
}
