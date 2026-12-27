// 只在 BOSS 顶层页面的隔离世界执行。函数会序列化，不能引用外层运行时符号。
// 页面文本一律视作数据。只读可见 UI，不碰 cookie、存储、站点私有 API 或页面脚本。
import type { BossBlock, Job, Observation } from "./types.ts";

export interface PageRequest {
  op: "identity" | "list" | "detail" | "greet" | "receipt" | "chat" | "progress" | "choose" | "select" | "submit" | "view";
  url?: string;
  job?: Job;
  identity?: string;
  content?: string;
  token?: string;
  verifiedView?: boolean;
}
export interface PageResult {
  blocked?: BossBlock["code"];
  identity?: string;
  jobs?: Job[];
  observation?: Observation;
  clicked?: boolean;
  selected?: boolean;
  waiting?: boolean;
  needsView?: boolean;
}

export function bossPage(input: PageRequest, doc: any, loc: any): PageResult {
  const text = (el: any): string => (el?.innerText ?? el?.textContent ?? "").trim();
  const visible = (el: any) => el?.getClientRects().length > 0 && el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) !== false;
  const all = (root: any, selector: string): any[] => Array.from(root?.querySelectorAll(selector) ?? []).filter(visible);
  const first = (root: any, selector: string) => all(root, selector)[0];
  const only = (items: any[]) => items.length === 1 ? items[0] : null;
  const exact = (root: any, label: RegExp, selector = "a,button,[role=button]") =>
    only(all(root, selector).filter(e => label.test(text(e))));
  const enabled = (el: any) => !!el && !el.closest("[disabled],[aria-disabled=true],.disabled,.is-disabled");
  const wait = { waiting: true };
  const refuse = (blocked: BossBlock["code"]) => ({ blocked });
  const uncertain = (reason: string, contact: Observation["contact"] = "unknown"): PageResult =>
    ({ observation: { contact, resume: "unknown", reason } });
  const origin = "https://www.zhipin.com";
  const path = loc.pathname;
  const body = text(doc.body);
  if (loc.href === "about:blank" || !doc.body) return wait;
  if (loc.origin !== origin) return refuse("layout");
  if (/captcha|verify|security-check|safety/.test(path) || /安全验证|请完成验证|拖动滑块|人机验证|访问异常|请先验证/.test(body)
    || first(doc, "iframe[src*=captcha],iframe[src*=verify],.geetest_panel")) return refuse("challenge");
  if (/操作过于?频繁|沟通.{0,6}(?:达|到|超).{0,4}上限|访问频繁|访问过于频繁|请求过于频繁|频率过高|明天再来/.test(body))
    return refuse("limit");
  if (/passport|login/.test(path) || /扫码登录|登录后继续|请先登录/.test(body)) return refuse("login");
  if (doc.readyState !== "complete") return wait;

  // 名称与头像必须位于同一登录用户入口，不能取职位推荐、消息列表或招聘方的头像。
  const profiles = new Set<string>();
  for (const owner of all(doc, "a[href*='/web/geek/recommend'],.nav-figure,.nav-user .user-info,.user-nav .user-info")) {
    const scope = owner.closest(".nav-figure,.nav-user,.user-nav,.user-info,.user-center") ?? owner;
    const avatar = owner.querySelector("img") ?? scope.querySelector(".avatar img,img.avatar,.user-avatar img,.figure img");
    const avatarPath = avatar?.src?.startsWith("https://") ? new URL(avatar.src).pathname : "";
    const name = text(first(scope, ".user-name,.name,.nickname,a[href*='/web/geek/recommend']") ?? owner);
    if (name && name.length <= 48 && !/推荐|登录|注册|职位|\n/.test(name) && avatarPath && !/default|placeholder/.test(avatarPath))
      profiles.add(JSON.stringify([name, avatarPath]));
  }
  if (profiles.size > 1) return refuse("account");
  if (!profiles.size) {
    if (/登录[\/／注册 ]|注册[\/／ ]登录/.test(body)) return refuse("login");
    return wait;
  }
  const identity = [...profiles][0];
  if (input.op === "identity") return { identity };
  if (!input.identity || input.identity !== identity) return refuse("account");

  const jobId = (url: string): string => {
    const u = new URL(url, origin);
    return u.origin === origin ? u.pathname.match(/^\/job_detail\/([A-Za-z0-9_-]+)\.html$/)?.[1] ?? "" : "";
  };
  const salaryPat = /\d+(?:\.\d+)?\s*[-–~至]\s*\d+(?:\.\d+)?\s*[kK](?:[·•]\d+薪)?|面议/;
  const recommended = ".recommend,.recommend-job,.job-recommend,.related-jobs,[class*='recommend-'],[class*='-recommend'],[class*='related-job']";
  const conflicts = (el: any) => el && [el.dataset.jobId, el.dataset.jobid, el.dataset.encryptJobId]
    .some(id => id && id !== input.job?.id);
  const wrongLink = (el: any) => {
    const href = el?.closest("a")?.getAttribute("href")?.trim();
    if (!href || /^javascript:\s*(?:;|void\(0\);?)?$/i.test(href) || href === "#") return false;
    return jobId(href) !== input.job?.id;
  };
  if (input.op === "list") {
    const target = new URL(input.url!);
    const current = new URL(loc.href);
    if (path !== "/web/geek/jobs" || [...target.searchParams].some(([key, v]) =>
      current.searchParams.getAll(key).length !== 1 || current.searchParams.get(key) !== v)) return refuse("layout");
    const jobs = new Map<string, Job>();
    const list = only(all(doc, ".job-list-box,.job-list-container,.job-list,.search-job-list")
      .filter(el => !el.closest(recommended) && !first(el, ".job-list-box,.job-list-container,.job-list,.search-job-list")));
    const cards = all(list, ".job-card-wrapper,.job-card-box,li.job-card,:scope > li")
      .filter(el => !el.closest(recommended) && !first(el, recommended));
    // 不能因某张卡解析失败就把不完整结果当成首次基线。
    for (const card of cards.filter(c => !cards.some(parent => parent !== c && parent.contains(c)))) {
      const links = all(card, "a[href*='/job_detail/']");
      const link = links[0];
      const id = only([...new Set(links.map(a => jobId(a.href)))]);
      const title = text(first(card, ".job-name,.job-title,.job-name-text") ?? link);
      const company = text(first(card, ".company-name,.boss-name,.company-title,a[href*='/gongsi/']"));
      const city = text(first(card, ".job-area,.job-location,.job-city,.job-area-wrapper,.company-location,.city")).split(/[·•\s-]/)[0];
      const salary = text(first(card, ".salary,.job-salary,.red") ?? card).match(salaryPat)?.[0];
      if (!id || !title || !company || !city || !salary || title.length > 150 || company.length > 150 || city.length > 25)
        return wait;
      jobs.set(id, { id, title, company, city, salary, url: origin + "/job_detail/" + id + ".html" });
    }
    if (!jobs.size && !/没有找到相关职位|暂无相关职位|没有符合条件的职位/.test(body)) return wait;
    return { jobs: [...jobs.values()] };
  }

  const job = input.job!;
  const dialogs = all(doc, ".dialog-container,.dialog-wrap,.dialog-content,[role=dialog],.modal-content,.dialog-body,.dialog");
  const popup = (pattern: RegExp) => dialogs.find(e => pattern.test(text(e)));
  if (input.op === "detail" || input.op === "greet" || input.op === "receipt" || input.op === "chat") {
    if (jobId(loc.href) !== job.id) return refuse("layout");
    if (input.op === "receipt") {
      const refusal = popup(/工作经历不匹配|职位已关闭|职位已下线/);
      if (refusal) return { observation: { contact: "unknown", resume: "unknown", failed: true, reason: "平台提示经历不匹配或职位已关闭，未确认送达" } };
      const receipt = popup(/已向\s*BOSS\s*发送消息/i);
      if (!receipt) return wait;
      const greeting = text(receipt).match(/已向\s*BOSS\s*发送消息\s*([\s\S]+?)\s*如需修改打招呼内容/i)?.[1]?.trim();
      return { observation: { contact: "contacted", resume: "unknown", ...(greeting ? { greeting } : { reason: "已发出招呼，平台未显示正文" }) } };
    }
    if (dialogs.length) return wait;
    if (/该职位已关闭|该职位已下线|该职位已停止招聘/.test(body)) return uncertain("职位已关闭");
    // 推荐卡和主职位都可以有「立即沟通」。主职位无按钮时绝不回退到全页唯一的按钮。
    const otherJob = ".job-card-wrapper,.job-card-box,.job-list," + recommended;
    const primary = only(all(doc, ".job-primary").filter(el => !el.closest(otherJob)));
    if (!primary) return wait;
    const main = primary.closest(".job-banner") ?? primary;
    const buttons = all(main, "a,button,[role=button]").filter(el => !el.closest(otherJob));
    const start = only(buttons.filter(el => text(el) === "立即沟通"));
    const chat = only(buttons.filter(el => /^(继续沟通|继续聊|继续聊天)$/.test(text(el))));
    if ([main, primary, start, chat].some(conflicts) || wrongLink(start) || wrongLink(chat))
      return uncertain("职位操作入口与目标岗位不符");
    if (chat && !start) {
      if (input.op === "chat" && enabled(chat)) {
        chat.click();
        return { clicked: true };
      }
      return { observation: { contact: "contacted", resume: "unknown" } };
    }
    if (!enabled(start) || chat) return wait;
    if (/沟通过|已沟通|已投递|已打招呼|继续沟通|已向\s*BOSS\s*发送消息/i.test(body))
      return uncertain("页面同时出现已沟通和新沟通提示");
    const has = (root: any, selector: string, value: string) => !!value &&
      all(root, selector).some(el => !el.closest(otherJob) && (text(el) === value || el.title === value));
    if (!has(primary, "h1,.job-name,.job-title,.name", job.title)
      || !(has(main, ".company-name,.company-info a,.company-text", job.company)
        || has(doc, ".sider-company a,.job-company-info a,.job-boss-info .company-name", job.company))
      || !has(primary, "a,.job-area,.text-city,.job-location", job.city)
      || !has(primary, ".salary,.job-salary", job.salary))
      return uncertain("详情中的公司、岗位、城市或薪资与列表无法核对");
    if (input.op === "detail" && input.content &&
      text(only(all(main, ".greeting-text,.greet-text,.greeting-content"))) !== input.content)
      return uncertain("该页面无法核对指定招呼语。请在 BOSS 设置中核对，严格匹配时不会外发");
    if (input.op === "greet") {
      // 此按钮会立刻外发。没有可核对的预设时，只有明确许可使用平台当前招呼语才能点。
      if (input.content !== "" && (!input.content || text(only(all(main, ".greeting-text,.greet-text,.greeting-content"))) !== input.content))
        return refuse("content");
      start.click();
      return { clicked: true };
    }
    return { observation: { contact: "new", resume: "unknown" } };
  }

  if (path !== "/web/geek/chat") return wait;
  const thread = first(doc, ".chat-conversation,.chat-window,.chat-content,.conversation-wrap,.chat-dialog");
  if (!thread) return wait;
  // 同一招聘方可同时招多个岗位。只信当前会话顶部明确绑定的职位，不从左侧预览或任意聊天正文认领。
  const headers = all(thread, ".job-card,.job-info,.job-detail,.chat-job,.job-container,.chat-header,.job-wrap,.chat-job-info")
    .filter(el => !el.closest(".message-list,.chat-message,.chat-message-list,.message-wrap,.chat-record"));
  const jobRefs = (header: any) => {
    const ids = all(header, "a[href*='/job_detail/']").map(a => jobId(a.href));
    if (header.matches("a[href*='/job_detail/']")) ids.push(jobId(header.href));
    for (const el of [header, ...all(header, "[data-job-id],[data-jobid],[data-encrypt-job-id]")])
      for (const id of [el.dataset.jobId, el.dataset.jobid, el.dataset.encryptJobId]) if (id) ids.push(id);
    return ids;
  };
  const bound = headers.flatMap(jobRefs);
  if (!headers.length || bound.some(id => id !== job.id)) return wait;
  const history = first(thread, ".message-list,.chat-message,.chat-message-list,.message-wrap,.chat-record");
  if (!history) return wait;
  // 临时引用仅存于这次 CDP 隔离世界。DOM 重建、切换会话、导航或换账号都使授权失效。
  const key = Symbol.for("ownward-boss-context");
  const stamp = () => ({
    token: input.token, jobId: job.id, thread, history, headers, labels: headers.map(text),
  });
  const state = doc.defaultView[key];
  const same = !!input.token && state?.token === input.token && state.jobId === job.id && state.thread === thread &&
    state.history === history && headers.length === state.headers.length &&
    headers.every((el, i) => el === state.headers[i] && text(el) === state.labels[i]);
  if (!bound.length) {
    // 部分版本只有「查看职位」文本。仅允许打开它核实 ID，不能依靠同名公司/职位发附件。
    const view = only([...new Set(headers.flatMap(h => all(h, "a,button,[role=button],span,.view-job,.job-link")))]
      .filter(el => /^查看职位[\s\ue000-\uf8ff]*$/.test(text(el)) && !history.contains(el)));
    if (input.op === "view" && input.token && !dialogs.length && enabled(view) && !wrongLink(view)) {
      doc.defaultView[key] = { ...stamp(), view };
      view.click();
      return { clicked: true };
    }
    if (input.op !== "progress" || !input.verifiedView || !same || !view || view !== state.view)
      return { waiting: true, needsView: !!view };
  }
  if (jobRefs(history).some(id => id !== job.id) || /切换沟通职位|更换了沟通职位/.test(text(history)))
    return uncertain("会话含有其他职位，无法归属回复或附件", "contacted");
  const mineSelector = ".item-myself,.message-right,.message-item.self,.from-me";
  const otherSelector = ".item-friend,.message-left,.message-item.friend,.from-other";
  const ordered = all(history, mineSelector + "," + otherSelector);
  const mine = ordered.filter(row => row.matches(mineSelector));
  const theirs = ordered.filter(row => row.matches(otherSelector));
  const status = ".status,.message-status,.message-read,.read-status";
  const read = mine.some(row => !!exact(row, /^\[?已读\]?$/, status));
  const outbound = mine.find(row => exact(row, /^\[?(已读|送达|已送达)\]?$/, status));
  const replied = !!outbound && theirs.some(row => ordered.indexOf(row) > ordered.indexOf(outbound) && !row.matches(".system,.notice,.message-system") &&
    text(first(row, ".text,.message-text,.text-message,.message-content")).length > 0);
  // 对方发的任意文字不能被当成附件送达回执。
  const notices = all(history, ".message-system,.item-system,.system-msg,.system-notice,.resume-card,.message-resume")
    .filter(e => !theirs.some(row => row.contains(e)));
  const sent = notices.find(n => /您的附件简历.{0,120}已发送给(?:对方|Boss)|附件简历已发送成功/is.test(text(n)));
  const requested = notices.some(n => /已发送.{0,10}简历请求|等待对方同意|已向对方请求发送简历/.test(text(n)));
  const version = sent && text(first(sent, ".file-name,.resume-name"));
  const control = only([...new Set(all(thread, "button,a,[role=button],.resume-btn,span")
    .filter(el => !history.contains(el) && !dialogs.some(d => d.contains(el)) && /^(?:发简历|发送简历|选择附件简历|选择简历)$/.test(text(el)))
    .map(el => el.closest("button,a,[role=button],.resume-btn") ?? el))]);
  const locked = !enabled(control) || !!control.closest("[title*='双方回复后可用'],[data-title*='双方回复后可用']")
    || /双方回复后可用/.test(text(thread));
  const roots = dialogs.filter(el => !dialogs.some(parent => el !== parent && parent.contains(el)));
  const picker = only(roots);
  const canChoose = enabled(control) && !wrongLink(control) && !conflicts(control) &&
    (/^选择/.test(text(control)) || !!control.closest("[aria-haspopup=dialog],[title*='选择简历']"));
  // 只看到最近一屏消息不能据此断言从未发送过附件。起点必须来自消息列表本身而非联系人侧栏。
  const complete = !!exact(history, /^(没有更多了|没有更多消息|已加载全部消息|没有更早的消息)$/,
    ".no-more,.message-start,.load-more,.history-end,.message-system,.item-system,.list-end")
    && !first(thread, ".loading,.loading-more,.virtual-list,[aria-busy=true]")
    && !history.matches(".loading,.virtual-list,[aria-busy=true]");
  // 招呼弹窗回执可能丢失。仅回填完整会话中第一条已送达的本人纯文字，不读取其他聊天正文。
  const firstMessage = first(history, mineSelector + "," + otherSelector + ",.message-item,.message-row");
  const firstText = complete && outbound && firstMessage === outbound &&
    !outbound.matches(".system,.notice,.message-system,.item-system") &&
    !first(outbound, ".resume-card,.message-resume,.file-card,.message-file,.system,.notice,.message-system")
    ? only(all(outbound, ".message-text,.text,.text-message")) : null;
  const greeting = firstText && !firstText.querySelector("a,img,audio,video,button") ? text(firstText) : "";
  const possibleResume = !!first(history, ".resume-card,.message-resume,.file-card,.message-file") ||
    notices.some(n => /附件简历|发简历|发送简历|索要简历/.test(text(n)));
  const choosing = input.op === "select" || input.op === "submit";
  const canSend = bound.length && complete && !possibleResume && replied && !locked && canChoose && (!dialogs.length || choosing);
  const observation: Observation = {
    contact: "contacted", ...(read ? { read } : {}), ...(replied ? { replied } : {}),
    ...(greeting && greeting.length <= 1000 ? { greeting } : {}),
    resume: sent ? "sent" : requested ? "requested" : locked && control ? "locked" : canSend ? "ready" : "unknown",
    ...(version && !/…|\.\.\./.test(version) ? { version } : {}),
  };
  if (observation.resume === "unknown") observation.reason = !complete || possibleResume
    ? "无法确认完整会话中从未发送过附件" : "无法核实附件入口或指定版本的选择步骤";
  if (input.op === "progress" || observation.resume !== "ready") return { observation };
  if (input.op === "choose") {
    if (!input.token || dialogs.length || !canChoose) return refuse("content");
    const attempt = { ...stamp(), control, content: input.content, picker: null, changed: false };
    doc.defaultView[key] = attempt;
    // 用户在会话或弹窗中手动操作过，本轮不再确认发送。
    const cancel = (event: any) => { if (event.isTrusted) attempt.changed = true; };
    doc.addEventListener("pointerdown", cancel, true);
    doc.addEventListener("keydown", cancel, true);
    control.click();
    return { clicked: true };
  }
  if (!same || state.changed || state.control !== control || state.content !== input.content || !picker ||
      !/选择(?:附件)?简历|发送附件简历/.test(text(picker)) || jobRefs(picker).some(id => id !== job.id))
    return refuse("content");
  const rows = all(picker, "li,.resume-item,[role=radio],label");
  const row = only(rows.filter(el =>
    text(first(el, ".file-name,.resume-name") ?? el) === input.content));
  if (!row || !enabled(row) || /…|\.\.\./.test(input.content ?? "")) return refuse("content");
  const radio = row.querySelector("input[type=radio]");
  const selected = () => radio ? radio.checked : row.matches(".selected,.active,[aria-checked=true]");
  const submit = exact(picker, /^(发送|发送简历|发送附件简历|确认发送)$/, "button,a,[role=button]");
  if (!submit || wrongLink(submit) || wrongLink(row) || conflicts(submit)) return refuse("content");
  if (input.op === "select") {
    if (state.picker) return refuse("content");
    state.picker = picker;
    state.row = row;
    if (selected()) return { selected: true };
    if (!enabled(radio)) return refuse("content");
    radio.click();
    return { clicked: true };
  }
  if (state.picker !== picker || state.row !== row || !selected() ||
    rows.some(other => other !== row && (other.matches(".selected,.active,[aria-checked=true]") || other.querySelector("input:checked")))
    || !enabled(submit) || input.op !== "submit") return refuse("content");
  delete doc.defaultView[key];
  submit.click();
  return { clicked: true };
}
