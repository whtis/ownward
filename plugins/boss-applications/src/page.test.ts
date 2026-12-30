import { test, expect } from "bun:test";
import { Window } from "happy-dom";
import { bossPage, type PageRequest } from "./page.ts";
import { ChromeBoss } from "./browser.ts";

// 所有页面、账号、消息和 CDP 均为模拟，不启动浏览器、不发请求。
const site = "https://www.zhipin.com";
const search = site + "/web/geek/jobs?city=101010100&query=test";
const chat = site + "/web/geek/chat";
const job = {
  id: "testjob_123", title: "测试总监", company: "样例公司",
  city: "北京", salary: "60-80K", url: site + "/job_detail/testjob_123.html",
};
const account = '<div class="nav-figure"><a href="/web/geek/recommend"><img src="https://img.invalid/demo.jpg?private">样例用户</a></div>';
const detail = '<div class="job-primary"><h1>测试总监</h1><a>北京</a><span class="salary">60-80K</span>' +
  '<a class="company-name">样例公司</a><button>立即沟通</button></div>';
const thread = (messages: string, control = 'title="双方回复后可用"') =>
  '<div class="chat-conversation"><div class="job-card"><a href="' + job.url + '">查看职位</a></div>' +
  '<div class="message-list">' + messages + '</div><button ' + control + '>发简历</button></div>';

function mock(url: string, body: string) {
  const win = new Window({ url, settings: { enableImageFileLoading: false, enableJavaScriptEvaluation: false } });
  const doc = win.document;
  Object.defineProperty(doc, "readyState", { value: "complete" });
  Object.defineProperty(win.HTMLElement.prototype, "getClientRects", { configurable: true, value() { return [1]; } });
  doc.body.innerHTML = account + body;
  const identity = bossPage({ op: "identity" }, doc, win.location).identity;
  const run = (op: PageRequest["op"], content?: string, verifiedView?: boolean) =>
    bossPage({ op, identity, url, job, content, token: "test-attempt", verifiedView }, doc, win.location);
  return { doc, identity, run, loc: win.location };
}

test("BOSS 只读检索必须核对筛选和完整卡片，剔除跟踪参数，身份不含头像查询串", () => {
  const card = '<li class="job-card-wrapper"><a href="' + job.url + '?secret=123" class="job-name">测试总监</a>' +
    '<span class="salary">60-80K</span><span class="company-name">样例公司</span><span class="job-area">北京·海淀</span></li>';
  const { run, doc, loc, identity } = mock(search, '<ul class="job-list-box">' + card + '</ul>' +
    '<div class="job-recommend"><ul class="job-list-box">' + card.replace(job.id, "wrong_job") + '</ul></div>');
  expect(identity).not.toContain("private");
  expect(run("list").jobs).toEqual([job]);
  const nested = card.replace(job.id, "nested_recommendation").replace('<li class="job-card-wrapper">', '<li><div class="job-recommend">').replace("</li>", "</div></li>");
  doc.querySelector(".job-list-box")!.insertAdjacentHTML("beforeend", nested);
  expect(run("list").jobs).toEqual([job]);
  const mixed = mock(search, '<ul class="job-list-box">' +
    card.replace("</li>", '<a href="/job_detail/different_job.html">另一岗位</a></li>') + '</ul>');
  expect(mixed.run("list").waiting).toBe(true);
  expect(bossPage({ op: "list", identity, url: search + "&salary=407" }, doc, loc).blocked).toBe("layout");
  doc.querySelector(".job-area")!.remove();
  expect(run("list").waiting).toBe(true);
});

test("BOSS 身份、原岗位和平台招呼语任一不明都不点立即沟通，继续沟通只可跟踪", () => {
  const { run, doc, loc, identity } = mock(job.url, detail);
  let clicks = 0;
  const btn = doc.querySelector("button")!;
  btn.onclick = () => { clicks++; };
  expect(run("detail").observation?.contact).toBe("new");
  expect(run("detail", "指定文案").observation?.contact).toBe("unknown");
  expect(run("greet", "指定文案").blocked).toBe("content");
  expect(bossPage({ op: "greet", identity, job: { ...job, id: "mismatch" }, content: "" }, doc, loc).blocked).toBe("layout");
  expect(bossPage({ op: "greet", identity, job: { ...job, salary: "70-90K" }, content: "" }, doc, loc).observation?.contact).toBe("unknown");
  expect(clicks).toBe(0);
  expect(run("greet", "").clicked).toBe(true);
  btn.textContent = "继续沟通";
  expect(run("greet", "").observation?.contact).toBe("contacted");
  doc.querySelector("img")!.src = "https://img.invalid/another.jpg";
  expect(run("greet", "").blocked).toBe("account");
  expect(clicks).toBe(1);
});

test("BOSS 详情没有按钮时不能误点推荐卡，主职位缺失的信息不能拿其他职位补全", () => {
  const { run, doc } = mock(job.url, detail.replace("<button>立即沟通</button>", "") +
    '<div class="job-card-wrapper"><button>立即沟通</button><span class="salary">60-80K</span></div>');
  let clicks = 0;
  doc.body.addEventListener("click", () => clicks++);
  expect(run("greet", "").clicked).toBeUndefined();
  doc.querySelector(".job-primary .salary")!.remove();
  doc.querySelector(".job-primary")!.innerHTML += "<button>立即沟通</button>";
  expect(run("greet", "").observation?.contact).toBe("unknown");
  expect(clicks).toBe(0);
  for (const attr of ['href="/job_detail/another.html"', 'href="https://example.invalid/"', 'data-jobid="another"']) {
    const page = mock(job.url, detail.replace("<button>立即沟通</button>", '<a ' + attr + '>立即沟通</a>'));
    expect(page.run("greet", "").observation?.contact).toBe("unknown");
  }
});

test("BOSS 招呼回执只认本人职位弹窗，正文不从配置猜，拦阻页优先", () => {
  const { run, doc } = mock(job.url, detail + '<p>已向BOSS发送消息</p>');
  expect(run("receipt").waiting).toBe(true);
  doc.body.innerHTML += '<div class="dialog-container">已向BOSS发送消息 样例招呼 如需修改打招呼内容</div>';
  expect(run("receipt").observation).toEqual({ contact: "contacted", resume: "unknown", greeting: "样例招呼" });
  for (const [body, code] of [["工作经历不匹配","failed"],["扫码登录","login"],["安全验证","challenge"],["今日沟通已达上限","limit"]] as const) {
    doc.body.innerHTML = account + '<div role="dialog">' + body + '</div>';
    if (code === "failed") expect(run("receipt").observation?.failed).toBe(true);
    else expect(run("greet", "").blocked).toBe(code);
  }
});

test("BOSS 跟踪只看当前职位，已读、对方回复、附件请求与送达分开取证", () => {
  const { run, doc } = mock(chat, '<div>已读 已发送给对方</div>' + thread('<div class="item-myself"><span class="status">已读</span></div>'));
  expect(run("progress").observation).toEqual({ contact: "contacted", read: true, resume: "locked" });
  const history = doc.querySelector(".message-list")!;
  history.innerHTML += '<div class="item-friend"><span class="text">您的附件简历已发送给对方</span></div>';
  expect(run("progress").observation?.replied).toBe(true);
  expect(run("progress").observation?.resume).toBe("locked");
  history.innerHTML += '<div class="item-system">已发送附件简历请求</div>';
  expect(run("progress").observation?.resume).toBe("requested");
  history.innerHTML += '<div class="item-system">您的附件简历<span class="file-name">demo.pdf</span>已发送给Boss</div>';
  expect(run("progress").observation).toMatchObject({ resume: "sent", version: "demo.pdf" });
  doc.querySelector(".job-card a")!.setAttribute("href", "/job_detail/other_role.html");
  expect(run("progress").observation).toBeUndefined();
});

const conversation = '<div class="item-myself"><span class="status">送达</span></div><div class="item-friend"><span class="text">回复</span></div>';
const beginning = '<div class="no-more">没有更多了</div>';

test("BOSS 从完整历史只回填首条本人已发纯文字，不读后续内容、系统通知或其他职位", () => {
  const outgoing = '<div class="item-myself"><span class="status">送达</span><span class="message-text">样例问候</span></div>';
  const later = outgoing.replace("样例问候", "另一条自荐");
  const page = (messages: string) => mock(chat, thread(messages + later)).run("progress").observation;
  expect(page(beginning + outgoing)?.greeting).toBe("样例问候");
  expect(page(outgoing)?.greeting).toBeUndefined();
  expect(page(beginning + outgoing.replace("送达", "发送中"))?.greeting).toBeUndefined();
  expect(page(beginning + outgoing.replace("item-myself", "item-myself system"))?.greeting).toBeUndefined();
  expect(page(beginning + outgoing.replace("item-myself", "item-friend"))?.greeting).toBeUndefined();
  expect(page(beginning + outgoing + '<a href="/job_detail/other_id.html">切换职位</a>')?.greeting).toBeUndefined();
});

test("BOSS 只读到最近一页、加载中、历史附件无法辨认时均不补发", () => {
  for (const extra of ["", beginning + '<div class="loading">加载中</div>', beginning + '<div class="resume-card">附件</div>']) {
    const { run } = mock(chat, beginning + thread(extra + conversation, 'aria-haspopup="dialog"'));
    expect(run("progress").observation?.resume).toBe("unknown");
    expect(run("choose", "demo.pdf").clicked).toBeUndefined();
  }
  const inverted = '<div class="item-friend"><span class="text">先收到消息</span></div><div class="item-myself"><span class="status">送达</span></div>';
  const page = mock(chat, thread(beginning + inverted, 'aria-haspopup="dialog"'));
  expect(page.run("progress").observation?.replied).toBeUndefined();
  expect(page.run("progress").observation?.resume).toBe("unknown");
});

test("BOSS 查看职位后校验原窗口及原会话，间接证据只读", () => {
  const { run, doc } = mock(chat, thread(beginning + conversation, 'aria-haspopup="dialog"').replace(' href="' + job.url + '"', ""));
  expect(run("progress").needsView).toBe(true);
  expect(run("view").clicked).toBe(true);
  expect(run("progress", "", true).observation).toMatchObject({ replied: true, resume: "unknown" });
  doc.querySelector(".job-card")!.innerHTML = "<span>查看职位</span>";
  expect(run("progress", "", true).observation).toBeUndefined();
});

const modal = '<div role="dialog">选择附件简历<li class="selected">demo.pdf</li><button id="send">发送简历</button></div>';
function picker(markup = modal) {
  const { run, doc } = mock(chat, thread(beginning + conversation, 'aria-haspopup="dialog"'));
  doc.querySelector("button")!.onclick = () => doc.body.insertAdjacentHTML("beforeend", markup);
  expect(run("progress").observation?.resume).toBe("ready");
  expect(run("choose", "demo.pdf").clicked).toBe(true);
  return { run, doc };
}

test("BOSS 仅提交解锁后、唯一选中且文件名完全一致的附件，对方回复不会触发文本回复", () => {
  const { run, doc } = picker();
  let clicks = 0;
  doc.querySelector("#send")!.addEventListener("click", () => clicks++);
  expect(run("select", "different.pdf").blocked).toBe("content");
  expect(run("select", "demo.pdf").selected).toBe(true);
  expect(run("submit", "demo.pdf").clicked).toBe(true);
  expect(run("submit", "demo.pdf").blocked).toBe("content");
  expect(clicks).toBe(1);
});

test("BOSS 附件拒绝预存弹窗、其他职位、多弹窗、多选、选完后换窗", () => {
  const other = modal.replace('role="dialog"', 'role="dialog" data-job-id="other_123"');
  const existing = mock(chat, thread(beginning + conversation, 'aria-haspopup="dialog"') + modal);
  expect(existing.run("progress").observation?.resume).toBe("unknown");
  expect(existing.run("choose", "demo.pdf").clicked).toBeUndefined();
  for (const invalid of [other, modal + modal]) {
    expect(picker(invalid).run("select", "demo.pdf").blocked).toBe("content");
  }
  for (const change of ["replace", "multiple", "conflict"]) {
    const { run, doc } = picker();
    expect(run("select", "demo.pdf").selected).toBe(true);
    const popup = doc.querySelector("[role=dialog]")!;
    if (change === "replace") popup.outerHTML = modal;
    if (change === "multiple") popup.insertAdjacentHTML("beforeend", '<li class="selected">other.pdf</li>');
    if (change === "conflict") popup.setAttribute("data-job-id", "another");
    expect(run("submit", "demo.pdf").blocked).toBe("content");
  }
});
test("Chrome 专窗隔离脚本可串行化，暂停发生在调用前不会点击，不能把台账历史发往页面", async () => {
  const { doc, loc } = mock(job.url, detail);
  let clicks = 0;
  doc.querySelector("button")!.onclick = () => {
    clicks++;
    doc.body.innerHTML += '<div role="dialog">已向BOSS发送消息 招呼 如需修改打招呼内容</div>';
  };
  const browser = new ChromeBoss("unused", () => ({
    dead: false, close() {},
    async call(method: string, args: any) {
      if (method === "Target.createTarget") return { targetId: "tab" };
      if (method === "Target.attachToTarget") return { sessionId: "s" };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame", url: job.url } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
      if (method === "Runtime.evaluate") {
        expect(args.expression).not.toContain("private-event");
        expect(args.contextId).toBe(3);
        return { result: { value: Function("document", "location", "return " + args.expression)(doc, loc) } };
      }
      return {};
    },
  }));
  const id = await browser.account();
  const row = { ...job, events: ["private-event"] };
  await expect(browser.send(row, id, "greet", "", () => { throw Error("paused"); })).rejects.toThrow("paused");
  expect(clicks).toBe(0);
  expect((await browser.send(row, id, "greet", "", () => {})).greeting).toBe("招呼");
  expect(clicks).toBe(1);
});

test("Chrome 从已沟通详情进入聊天，附件只在最终确认时占用配额，申请不冒充送达", async () => {
  const role = mock(job.url, detail.replace("立即沟通", "继续沟通"));
  const current = mock(chat, thread(beginning + conversation, 'aria-haspopup="dialog"'));
  let page = role;
  role.doc.querySelector("button")!.onclick = () => { page = current; };
  current.doc.querySelector("button")!.onclick = () => {
    current.doc.body.insertAdjacentHTML("beforeend", modal);
    current.doc.querySelector("#send")!.addEventListener("click", () => {
      current.doc.querySelector("[role=dialog]")!.remove();
      current.doc.querySelector(".message-list")!.insertAdjacentHTML("beforeend", '<div class="item-system">已发送附件简历请求</div>');
    });
  };
  const browser = new ChromeBoss("mock", () => ({
    dead: false, close() {},
    async call(method: string, args: any) {
      if (method === "Target.createTarget") return { targetId: "tab" };
      if (method === "Target.attachToTarget") return { sessionId: "s" };
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "frame", loaderId: page.loc.href, url: page.loc.href } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 3 };
      if (method === "Runtime.evaluate")
        return { result: { value: Function("document", "location", "return " + args.expression)(page.doc, page.loc) } };
      return {};
    },
  }));
  const checks: boolean[] = [];
  const result = await browser.send(job, await browser.account(), "resume", "demo.pdf", commit => checks.push(commit!));
  expect(checks).toEqual([false, false, true]);
  expect(result.resume).toBe("requested");
});
