// 编码流水线的路线（V3 P3.1）。派给角色的改代码任务按这里写的走：
//   判断 → 方案 →（方案评审 → 改一次方案）→ 实现 → 自测 → 评审 →（修改 → 自测 → 评审）× N
//   → verify → 推分支 / 开 PR → 等 CI → 合 integration + 预发布 → 待上线（verify / CI 没过回「修改」，修完照常再测再审）
//
// ── 怎么读 ──
//   run("段")   让模型跑这一段（每段新会话、按 conf.stages.<段>.model 换模型，只带上一段的产物），返回这一段
//               ```ownward-stage 结果块里的 JSON。自测段多一个 verdict：Ownward 从测试命令的真实退出码认出来的
//               { passed, failed }，认不出是 null。第二个参数 { note } 是给这一段的说明（显示在节点上，也决定指令里带什么，见下）。
//   Kernel 段（Ownward 自己跑，不花模型 token，也用 run 拿结果）：
//     run("verify")  在任务 worktree 跑项目登记的 verify 命令（pipeline.coding.projects.<项目>.verify，没登记认仓库根的 verify.sh），
//                    → { passed, command, exitCode, tail }；没有命令 → { skipped: true, reason }
//     run("ship")    推分支 + 开 PR（不合；同一分支开着的 PR 接着用）→ { prUrl?, base?, nothing? }（nothing = 没有提交，不用推）
//     run("ci")      等 PR 的检查跑完 → { state: "pass" | "fail" | "none", failed?, url? }；none = 没有检查或没有 PR。
//                    一直 pending 由 Ownward 自己等（60 分钟还没结果停下等人），不会走到脚本里
//     run("stage")   合 integration，合进去了再跑项目登记的预发布命令（projects.<项目>.stage）→ 和 verify 同形；
//                    没合进去 / 没登记 → { skipped: true, reason }
//   stop(话)    停下等人（开 Action + 飞书）。answered(话)：办完了、不交付。ship()：交付收尾，进待上线。
//               这三个会直接结束这一次，写不写 return 都行。
//               （这一轮没跑过 verify 就 ship() 的——老路线——由 Ownward 一口气推分支 / 开 PR / 合 integration，不等 CI、不预发布）
//   conf        config.json 里 pipeline.coding 的规则：skip / maxTestRounds / maxReviewRounds / stages.<段>.model ……
//               注意 conf 是「现在」的规则：要不要跳过方案 / 评审已经由 Ownward 在判断 / 自测段收尾时记进结果
//               （triage.skipPlan、test.skipReview），读记下的值，没记（很老的记录）才看 conf.skip——事后改规则，在跑的线才对得上记录
//   from        这一轮从哪一段进来：正常是 "triage"；上线前人追加了话，从 "fix" 重新入线（前面的段不再走）
//   一段没跑完、被人停掉、没给结果块，Ownward 自己停下等人，不会走到脚本里——脚本只管「跑完了、结果是这样，下一步去哪」。
//
// ── 怎么改 ──
//   改路线就改这个文件，不改代码。也可以另写一个，在 config.json 里 pipeline.coding.script 指过去
//   （写文件名就在 prompts/pipelines/ 下找，也可以写绝对路径，比如 vault 里的）。保存后下一轮 sweep 就生效。
//   能跑的段只有 triage / plan / planReview / implement / test / review / fix（每段的指令在 src/pipeline.ts stagePrompt）
//   和 Kernel 段 verify / ship / ci / stage（执行在 src/pipeline-runner.ts）。run("ship") 要在 run("verify") 之后（这一轮有 verify 记录才是新路线的推分支）。
//   Codex 外部评审（stages.review.provider: "codex"）由 Ownward 处理，这里照样写 run("review")。
//   note 的开头有含义：修改段 note 以「评审」开头 → 指令里带评审意见；以「自测」开头 → 带自测失败；
//   以「verify」开头 → 带 verify 的命令和输出尾巴；以「CI」开头 → 带没过的检查和 PR；
//   自测段 note 以「没认出」开头 → 指令里点明测试命令要单独跑。
//
// ── 不能做什么（重要）──
//   Ownward 每 10 秒都把这个函数从头跑一遍（重放）：跑过的段直接拿记录里的结果，第一个还没跑的段就是下一步。
//   所以这里只能「看结果、定路线」：
//   - 不要有副作用：不读写文件、不发请求、不 import 别的东西、不改 conf；
//   - 不要看时间、不要用随机数（Date / Math.random）：同样的记录必须走到同样的下一步；
//   - 不要用 try/catch 包 run / stop / ship：它们靠抛信号停住，吞掉了 Ownward 也会以第一次停住为准，但读起来会误导人；
//   - 计数用脚本里的变量就行（每次重放都从 0 数起，数到的就是这一轮真实发生过的次数）；被人点「重来」的那一次不算。
//
// ── 改完怎么验 ──
//   bun test src/pipeline-engine.test.ts     （默认路线和原来的状态机逐条对照；改了路线要同步改那里的期望）
//   语法错、没导出、跑出异常：流水线会停下，节点上写着是这个文件的哪一行。

/** 节点条：顺序和名字（任务页顶上那一排）。verify / ship / ci / stage / release 由 Ownward 做 */
export const phases = [
  { stage: "triage", label: "判断" },
  { stage: "plan", label: "方案" },
  { stage: "planReview", label: "方案评审" },
  { stage: "implement", label: "实现" },
  { stage: "test", label: "自测" },
  { stage: "review", label: "评审" },
  { stage: "fix", label: "修改" },
  { stage: "verify", label: "verify" },
  { stage: "ship", label: "推分支 / PR" },
  { stage: "ci", label: "CI" },
  { stage: "stage", label: "预发布" },
  { stage: "release", label: "待上线" },
];

export default async function coding({ run, conf, from, stop, answered, ship }) {
  // ── 一、判断：这件事走哪条路 ──
  if (from === "triage") {
    const t = await run("triage");
    // answer：简单查询，判断段当轮就答完了
    if (t.route === "answer") answered("查询类，直接回答了");
    // do：不改仓库代码但要动手（查库出报告、写文档、跑脚本）：「实现」段用实现的模型办完就收尾，不自测、不评审、不推 PR
    if (t.route === "do") {
      await run("implement");
      answered("不涉及代码改动，办完了");
    }
    if (t.route !== "simple" && t.route !== "code") stop(`「判断」给了认不出的路线：${String(t.route)}`);
    // code 先写方案；simple（改动小而明确）或规则里 skip 了 plan，直接实现
    const skipPlan = typeof t.skipPlan === "boolean" ? t.skipPlan : conf.skip.includes("plan");
    if (t.route === "code" && !skipPlan) {
      const plan = await run("plan");
      if (typeof plan.plan !== "string" || !plan.plan.trim()) stop("「方案」是空的");
      // 改动大（要改的文件数到 conf.planReviewMinFiles，0 = 都审）或方案自己标了 risk: high：写代码前先换个模型审方案。
      // 要不要审由 Ownward 在方案段收尾时定下、记进 plan.reviewPlan（src/pipeline.ts needsPlanReview）；这里只读它，
      // 不按当前规则重算——事后改了规则，在跑的线重放时才对得上记录
      if (plan.reviewPlan === true) {
        const pr = await run("planReview");
        if (pr.verdict === "revise") {
          // 按意见改一次方案（带上一版和意见，只改指出的地方），改完直接实现，不审第二遍：写完代码还有评审
          const again = await run("plan", { note: "方案评审：要改" });
          if (typeof again.plan !== "string" || !again.plan.trim()) stop("「方案」是空的");
        } else if (pr.verdict !== "pass") stop(`「方案评审」给了认不出的结论：${String(pr.verdict)}`);
      }
    }
    await run("implement");
  } else if (from === "fix") {
    // 上线前追加的话：作为对这个改动的修改，从「修改」重新入线
    await run("fix");
  } else if (from !== "review") {
    stop(`不知道从「${from}」怎么接着走`);
  }
  // （from === "review"：这一轮的记录从评审开始，只有恢复老数据时会碰到，直接接着评审）

  // ── 二、自测 → 评审 → verify → 推分支开 PR → CI，哪一步没过回「修改」，修完从自测重来 ──
  let testFixes = 0;   // 这一轮里因为自测 / verify / CI 没过回修改的次数（共用上限 conf.maxTestRounds）
  let reruns = 0;      // 这一轮里「没认出测试结果」重跑自测的次数（只给一次）
  let reviewFixes = 0; // 这一轮里评审要改的次数（上限 conf.maxReviewRounds）。verify / CI 回修之后那次评审通过了不算
  async function untilTestsPass() {
    let note;
    for (;;) {
      const test = await run("test", { note });
      const v = test.verdict;
      // 过了：带上评审的说明，和这一段收尾时记下的「跳不跳过评审」
      if (v ? v.passed : test.noTests === true) return { note: v ? undefined : "项目没有可跑的测试，没有自测结果", skipReview: typeof test.skipReview === "boolean" ? test.skipReview : conf.skip.includes("review") };
      if (!v) {
        // 没认出结果是测量的问题，不是代码的问题：重跑一次自测并点明跑法，再认不出才停
        if (reruns >= 1) stop("两次都没认出测试结果（命令没有单独跑，看不出退出码），停下等你");
        reruns++;
        note = "没认出测试结果：测试命令和别的命令拼在了一起，看不出退出码";
        continue;
      }
      const why = `测试没过：${v.failed.join("、")}`;
      if (testFixes >= conf.maxTestRounds) stop(`自测 ${testFixes + 1} 次都没过（${why}），停下等你`);
      testFixes++;
      await run("fix", { note: `自测：${why}` });
      note = undefined;
    }
  }
  // verify / CI 没过：回修改，和自测共用回修上限。note 的开头（verify / CI）决定修改段的指令里带什么
  async function fixGate(why) {
    if (testFixes >= conf.maxTestRounds) stop(`${why}；自测 / verify / CI 已经回修 ${testFixes} 次，停下等你`);
    testFixes++;
    await run("fix", { note: why });
  }
  const exit = (d) => (d.exitCode === null || d.exitCode === undefined ? "没跑起来" : `退出码 ${d.exitCode}`);

  let fromReview = from === "review";   // 这一轮的记录从评审开始：第一次直接评审（不管规则跳没跳过评审）
  for (;;) {
    const tested = fromReview ? { note: undefined, skipReview: false } : await untilTestsPass();
    const reviewNote = tested.note;
    if (fromReview || !tested.skipReview) {
      fromReview = false;
      const review = await run("review", { note: reviewNote });
      // 写了 pass 却列了没过的验收（acceptance 里 status 为 fail）或被改回去的已定事项（drift）：评审自己说的不成立，按要改走。
      // uncovered（看不出成立没有）不挡交付，显示在待上线给人看
      // 和 src/pipeline.ts reviewBlockers 同一口径：id / what 只认非空字符串
      const str = (v) => typeof v === "string" && v.trim() !== "";
      const failedAc = Array.isArray(review.acceptance) ? review.acceptance.filter((a) => a && str(a.id) && a.status === "fail").length : 0;
      const drift = Array.isArray(review.drift) ? review.drift.filter((x) => str(x) || (x && str(x.what))).length : 0;
      const contradicts = review.verdict === "pass" && failedAc + drift > 0;
      if (review.verdict !== "pass" || contradicts) {
        if (review.verdict !== "changes" && !contradicts) stop(`「评审」给了认不出的结论：${String(review.verdict)}`);
        reviewFixes++;
        if (reviewFixes >= conf.maxReviewRounds) stop(`评审 ${reviewFixes} 轮还有意见，停下等你`);
        await run("fix", { note: contradicts ? "评审：结论写了通过，但列了没过的验收或被改回去的已定事项，按要改处理" : "评审：要改" });
        continue;
      }
    }

    // ── 三、交付前后的闸（Ownward 自己跑）──
    const v = await run("verify");
    if (!v.skipped && v.passed !== true) { await fixGate(`verify：\`${String(v.command ?? "")}\` ${exit(v)}`); continue; }
    const pushed = await run("ship");
    if (pushed.nothing) ship();   // 这次没有产生提交：不用等 CI、不合、不预发布
    const ci = await run("ci");
    if (ci.state === "fail") { await fixGate(`CI：没过的检查 ${Array.isArray(ci.failed) && ci.failed.length ? ci.failed.join("、") : "（没拿到名字）"}`); continue; }
    // 已经合进 integration 了：预发布没过不自动回修，停下等人
    const st = await run("stage");
    if (!st.skipped && st.passed !== true) {
      const tail = String(st.tail ?? "").trim().split("\n").slice(-5).join("\n");
      stop(`预发布没过（\`${String(st.command ?? "")}\` ${exit(st)}），已经合进 integration，停下等你${tail ? `：\n${tail}` : ""}`);
    }
    ship();
  }
}
