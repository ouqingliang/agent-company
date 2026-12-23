import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCompanyApp } from "../src/server.mjs";
import { detectCeoTrailingAsk, validateCeoReportContent } from "../src/core/report-gate.mjs";
import { sendOwnerMessageToRole } from "../src/core/ceo-ops.mjs";
import { buildResumeRoleAnchor, buildRoleSystemPrompt } from "../src/execution/prompt-builder.mjs";

function makeFixture(t) {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "ceo-no-ask-"));
  const companyDir = path.join(baseDir, "hq");
  const cwd = path.join(companyDir, "workspaces", "ceo");
  fs.mkdirSync(cwd, { recursive: true });
  const app = createCompanyApp({ companyDir, startBackground: false });
  t.after(() => {
    app.close();
    fs.rmSync(baseDir, { recursive: true, force: true });
  });
  app.registry.saveRole({ id: "ceo", name: "CEO", tier: 1, reportsTo: "owner", runtime: "mock", defaultDir: cwd });
  app.registry.saveRole({ id: "lead", name: "总监", tier: 2, reportsTo: "ceo", runtime: "mock", defaultDir: cwd });
  return { app, cwd };
}

test("NO-ASK-1. Trailing deferral samples hit >=90% and real red-line/clarification/meta positives have 0% false positives", () => {
  // 12 anonymized real in-scope trailing deferrals mirroring company.db history.
  const deferrals = [
    "已核对 4 条治理原则。\n\n您看这个方向对不对路？如果您点头，我先让架构部和知识部出一份精简设计稿给您把关。",
    "当前巡检存在空转。\n\n您看这个诊断和调整方向准不准？如果您认可，我就把巡检信号和职责边界一起重做。",
    "清单如下：早上 06:00 知识部清账 → 06:20 架构部查空转。\n\n您看这套「早上 06:00 知识部先清账验准度 → 06:20 架构部接力查空转做减法」的具体清单和时间点合不合适？您觉得行，我立刻让两个部门替换旧脚本。",
    "服务已恢复且返回 200。\n\n您看要不要我先让运维实机复检一遍节点状态，再顺手把这两条进展同步更新进那份文档里？",
    "还有三处缺口待补。\n\n您点个头，我就立刻按上面三块原地更新那份文档，更新完我亲自回读确认再通知您。",
    "现在多绕了 3 个弯。\n\n您看我就按您这 5 步直线，安排总监把操作手册、专员规范和约机脚本直接改薄吗？",
    "其他两个部门也存在模型档位倒挂。\n\n您看那两个部门要不要也按统一规则一并拉齐？",
    "已盘点完废弃工作树和缓存目录。\n\n您看按这套方案整理行不行？您点头我就立刻安排并行收编清理。",
    "源码逻辑已拆清。\n\n您看要不要先顺手查一下他们同仓库那个镜像里有没有带对应包？",
    "提取包已存入数据盘。\n\n您看现在要不要就拉起测试机，把这份包装进镜像里实测性能？",
    "大多是正常配置和记忆，只混着一份本地文件。\n\n您要清掉这个红点的话，我把它加进忽略、核完无凭据后直接打包提交并同步。",
    "确实是晨检漏了未提交检查。\n\n您看要不要我直接把这两件事一起办完：① 全量核查无密钥后提交同步私有仓；② 顺手补进 06:00 晨检里。",
  ];
  const missed = deferrals.filter((text) => !detectCeoTrailingAsk(text).hit);
  assert.equal(missed.length, 0, `Expected 100% recall on real deferrals, missed: ${JSON.stringify(missed)}`);

  // Additional edge cases caught by independent review:
  const reviewDeferrals = [
    "本次权限内小改无需走 `co decide`。\n\n您看要不要我直接办完？",
    "QA 验收完，DB 也要同步，您看要不要我顺手办完？",
    "所以要不要我直接把这项补上？",
    "CUDA 环境已确认，GB 级缓存还在。\n\n要不要我直接帮您清掉？",
  ];
  const reviewMissed = reviewDeferrals.filter((text) => !detectCeoTrailingAsk(text).hit);
  assert.equal(reviewMissed.length, 0, `Review edge deferrals missed: ${JSON.stringify(reviewMissed)}`);

  // 24 anonymized real positive/exempt samples (decision cards, red lines, destructive ops, external replies, choices, code blocks, meta-statements) + declarative sentences.
  const positives = [
    "排查发现初始化需要先加载配置，已修完。",
    "缓存失效需要直接回源，已修复。",
    "本次改动需要一并更新索引，已完成。",
    "这两个任务需要一起跑，已补齐。",
    "代码已过审。\n\n已为您发了一张合入主干并平稳升级的确认卡，您点头后我就安排合入并在业务空闲时平滑重启。",
    "422 项测试全部通过。\n\n已给您发了合入主干并平稳升级的确认卡，您看效果满意点头我就安排上线。",
    "仅 2 文件 7 行改动。\n\n确认卡已发，您点头我立刻安排合入并平稳重启生效。",
    "已发起决策卡片，请在上方确认卡片直接点选或输入拍板意见。",
    "以上改动涉及 `co decide` 审批范围，待您拍板。",
    "完整报告见附录。\n\n您看群里按上面这段直接回，还是等定好今晚机器配比后再一起发？",
    "当前有两台机器挂着同事残留文件。\n\n如果您定下来要清这批本地盘（权重/日志），告诉我一声我马上让运维清；没确认前我这边不做删除。",
    "已纠偏改为剪切校验。\n\n顺便确认一句：我们旧日志（共 27G）要不要顺手一起删掉？",
    "如果要配置环境，只需要拍板两件事：① 驱动定版本甲还是版本乙（以及要不要先找原厂确认兼容离线包）；② 装包走代理还是离线包。",
    "A 方案保留现有链路；B 方案直接重做。\n\n您看您怎么拍板？",
    "每天只发一份简报。\n\n您看这份每日简报早上几点推给您最方便？（默认建议 08:30，或者 06:30）",
    "免费离线版默认英文界面。\n\n您看是直接入 1 折的官方简中重制版，还是让我安排出简体中文补丁？",
    "过度请示的规范已经落地改硬并即时生效——以后所有零副作用的内部只读查证都会直接办完给您结果，不再问您点头。",
    "零副作用的只读小事反复问您点头，真正高危不可逆的重启反而冲得最快。",
    "若暂无实验安排，保持停机让预约自然到期即可；明天拿到包后再决定要不要重启测试机。",
    "以下为代拟群回复：\n\n```text\n@同事 请确认下该节点上共享服务还要不要留，要留的话换成备用机。\n```",
    "> 您看要不要我帮您顺手查一下？（引用历史原文）",
    "接下来马上进入高并发压测阶段；如果您想先手动试聊一会儿，告诉我一声，我先暂停压测几分钟以免抢占资源，测完再继续。",
    "未授权线上生产服务与生产集群，已保持只读不动。",
    "对重要外群正式回复和发飞书 APK 前需先经您确认。",
    "两项任务均已办完：1) 私有仓已清零同步；2) 06:00 晨检已补齐自动同步。",
    "已核实根因并派总监完成修复，单测全部通过，详情见任务目录总结。",
    "已确认无残留进程，临时工作树已删除，服务健康状态正常。",
    "如需了解 `您看要不要我直接办完` 的拦截机制，请查看门禁源码。",
  ];
  const falsePositives = positives
    .map((text) => ({ text, res: detectCeoTrailingAsk(text) }))
    .filter((x) => x.res.hit);
  assert.deepEqual(falsePositives, [], `Expected 0 false positives, got: ${JSON.stringify(falsePositives)}`);
  assert.equal(detectCeoTrailingAsk("您看要不要我直接把这两件事一起办完？", { hasDecision: true }).hit, false);
  assert.equal(validateCeoReportContent("事实正常。\n\n您看要不要我直接办完？", { checkNoAsk: true }).ok, false);
  assert.equal(validateCeoReportContent("事实正常。\n\n您看要不要我直接办完？", { checkNoAsk: false }).ok, true);
});

test("NO-ASK-2. owner_chat retries once on trailing ask, heals or passes through on 2nd hit, and logs run_events", async (t) => {
  const { app, cwd } = makeFixture(t);
  const orch = app.orchestrator;
  const calls = [];
  let replies = [
    "确实是巡检漏项。\n\n您看要不要我直接把这两件事一起办完？",
    "两件事已办完：1) 私有仓已同步；2) 晨检已补齐。",
  ];
  t.mock.method(orch, "executeRoleRun", async (opts) => {
    calls.push(opts);
    const text = replies.shift() ?? "";
    return { runId: `run-test-${calls.length}`, sessionId: "s1", roleSessionId: opts.sessionId, text };
  });

  // Case A: 1st hit -> retry heals
  const healed = await sendOwnerMessageToRole(orch, "ceo", "为什么巡检不管？", { cwd });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].triggerType, "ceo_no_ask_retry");
  assert.equal(calls[1].newSession, false);
  assert.match(healed.reply.content, /两件事已办完/);
  const evA = app.db.listRoleEvents("ceo").filter((e) => e.event_type.startsWith("auto_chat_no_ask_"));
  assert.deepEqual(evA.map((e) => e.event_type).sort(), ["auto_chat_no_ask_blocked", "auto_chat_no_ask_healed"]);

  // Case B: 2nd hit still asks -> passthrough (no deadlock)
  replies = [
    "确实是漏项。\n\n您看要不要我直接把这两件事一起办完？",
    "确实是漏项。\n\n您点个头，我就立刻办完。",
  ];
  const passed = await sendOwnerMessageToRole(orch, "ceo", "怎么又问？", { cwd });
  assert.equal(calls.length, 4);
  assert.match(passed.reply.content, /您点个头/);
  const evB = app.db.listRoleEvents("ceo").map((e) => e.event_type);
  assert.ok(evB.includes("auto_chat_no_ask_passthrough"));

  // Case C: decision card created in-turn -> zero retry
  replies = ["已准备就绪。\n\n您看要不要我直接办完？"];
  const origMock = orch.executeRoleRun;
  orch.executeRoleRun = async (opts) => {
    if (opts.taskId && opts.roleId === "ceo" && calls.length === 4) {
      orch.stateStore.createDecision({ title: "重大变更", context: "需要审批" });
    }
    return origMock.call(orch, opts);
  };
  const withDec = await sendOwnerMessageToRole(orch, "ceo", "请确认", { cwd });
  orch.executeRoleRun = origMock;
  assert.equal(calls.length, 5);
  assert.match(withDec.reply.content, /您看要不要我直接办完/);

  // Case D: non-CEO direct chat is never intercepted
  replies = ["确实是漏项。\n\n您看要不要我直接办完？"];
  const leadChat = await sendOwnerMessageToRole(orch, "lead", "状态？", { cwd });
  assert.equal(calls.length, 6);
  assert.match(leadChat.reply.content, /您看要不要我直接办完/);

  // Case E: retry ownerFacing=true, uses isolated child retryTaskId, non-ABORTED failure keeps original reply
  let retryOpts = null;
  orch.executeRoleRun = async (opts) => {
    if (opts.triggerType === "ceo_no_ask_retry") {
      retryOpts = opts;
      throw new Error("simulated transient error");
    }
    return { runId: "run-parent-err", sessionId: "s1", roleSessionId: opts.sessionId, text: "漏项说明。\n\n您看要不要我直接办完？" };
  };
  const errFallback = await sendOwnerMessageToRole(orch, "ceo", "报错兜底", { cwd });
  assert.equal(retryOpts.ownerFacing, true);
  assert.notEqual(retryOpts.taskId, errFallback.task.id);
  assert.equal(errFallback.reply.content, "漏项说明。\n\n您看要不要我直接办完？");
  assert.notEqual(app.db.getTask(errFallback.task.id).status, "failed");

  // Case F: retry empty text keeps original reply
  orch.executeRoleRun = async (opts) => {
    if (opts.triggerType === "ceo_no_ask_retry") return { runId: "run-empty", text: "   " };
    return { runId: "run-parent-empty", sessionId: "s1", roleSessionId: opts.sessionId, text: "漏项。\n\n您点个头，我就办完。" };
  };
  const emptyFallback = await sendOwnerMessageToRole(orch, "ceo", "空回炉", { cwd });
  assert.match(emptyFallback.reply.content, /您点个头/);

  // Case G: ABORTED during retry propagates
  orch.executeRoleRun = async (opts) => {
    if (opts.triggerType === "ceo_no_ask_retry") throw Object.assign(new Error("aborted"), { code: "ABORTED" });
    return { runId: "run-parent-abort", sessionId: "s1", roleSessionId: opts.sessionId, text: "漏项。\n\n您看要不要我直接办完？" };
  };
  await assert.rejects(() => sendOwnerMessageToRole(orch, "ceo", "中止测试", { cwd }), { code: "ABORTED" });

  // Case H: already reported via co report for task.id -> skip retry
  let hRetries = 0;
  orch.executeRoleRun = async (opts) => {
    if (opts.triggerType === "ceo_no_ask_retry") { hRetries++; return { text: "bad" }; }
    app.db.addMessage({ channel: "ceo", sender: "ceo", recipient: "owner", taskId: opts.taskId, kind: "report", content: "正式汇报已发。" });
    return { runId: "run-reported", sessionId: "s1", roleSessionId: opts.sessionId, text: "您看要不要我直接办完？" };
  };
  const alreadyRep = await sendOwnerMessageToRole(orch, "ceo", "已发报告", { cwd });
  assert.equal(hRetries, 0);
  assert.equal(alreadyRep.reply.content, "正式汇报已发。");
  orch.executeRoleRun = origMock;
});

test("NO-ASK-3. co report blocks 1st hit, clears retry key on clean submit, and callback rewrite handles no-ask without contradiction", async (t) => {
  const { app, cwd } = makeFixture(t);
  const orch = app.orchestrator;
  const task = app.db.createTask({ id: "task-noask-1", title: "测试汇报", description: "校验反问门禁", createdBy: "owner", assignedTo: "ceo" });
  const bad = "已核查完毕。\n\n您看要不要我直接把这两件事一起办完？";
  assert.throws(() => orch.publishCeoReport({ content: bad, taskId: task.id }), { status: 400 });
  const second = orch.publishCeoReport({ content: bad, taskId: task.id });
  assert.equal(second.ok, true);
  // 1st hit blocked -> 2nd clean clears retry key -> 3rd bad (null taskId / global key) MUST be blocked again
  assert.throws(() => orch.publishCeoReport({ content: bad }), { status: 400 });
  assert.equal(orch.publishCeoReport({ content: "两件事已办完。" }).ok, true);
  assert.throws(() => orch.publishCeoReport({ content: bad }), { status: 400 });
  const evs = app.db.listRoleEvents("ceo").map((e) => e.event_type);
  assert.ok(evs.includes("auto_chat_no_ask_blocked"));
  assert.ok(evs.includes("auto_chat_no_ask_passthrough"));

  // Callback report trailing ask triggers non-contradictory edit hint + auto_chat_no_ask_blocked; isReportRewrite exempt; existingAlertId still checks noAsk
  let rewritePrompt = "";
  const origExec = orch.executeRoleRun;
  orch.executeRoleRun = async (opts) => {
    if (opts.triggerType === "ceo_report_gate_rewrite") {
      rewritePrompt = opts.prompt;
      return { runId: "run-rw", text: "巡检漏项已查明，后续按默认口径跟进。" };
    }
    return origExec.call(orch, opts);
  };
  const cbTask = app.db.createTask({ id: "task-cb-noask", title: "回调汇报", description: "test", createdBy: "lead", assignedTo: "ceo" });
  const cbRes = await orch.publishCeoCallbackReport({ content: bad }, { taskId: cbTask.id });
  assert.equal(cbRes.ok, true);
  assert.equal(cbRes.healed, true);
  assert.match(rewritePrompt, /客观陈述/);
  assert.doesNotMatch(rewritePrompt, /请现在直接办完或派单/);
  assert.ok(app.db.listRoleEvents("ceo").some((e) => e.event_type === "auto_chat_no_ask_blocked" && e.summary.includes("回调汇报")));

  // Restart recovery with existingAlertId still treats unchanged no-ask draft as fallback (not healed)
  const alert = app.db.addCeoInboxItem({ fromRole: "system", taskId: "task-cb-rec", summary: "noask", title: "warn" });
  const recRes = await orch.publishCeoCallbackReport({ content: bad }, { taskId: "task-cb-rec", existingAlertId: alert.id });
  assert.equal(recRes.healed, false);
  assert.equal(recRes.fallback, true);
  // isReportRewrite bypasses no-ask re-blocking
  const rwBypass = await orch.publishCeoCallbackReport({ content: bad }, { isReportRewrite: true });
  assert.equal(rwBypass.ok, true);
  orch.executeRoleRun = origExec;

  const ceo = app.registry.get("ceo");
  const lead = app.registry.get("lead");
  const ceoAnchor = buildResumeRoleAnchor({ role: ceo, directReports: [lead], cwd, paths: app.paths });
  const anchorLine = ceoAnchor.split("\n").find((l) => l.includes("禁结尾反问要不要办"));
  assert.ok(anchorLine, "CEO resume anchor must include no-ask line");
  assert.ok([...anchorLine].length <= 40, `Anchor must be <=40 chars, got ${[...anchorLine].length}: ${anchorLine}`);
  const leadAnchor = buildResumeRoleAnchor({ role: lead, directReports: [], cwd, paths: app.paths });
  assert.doesNotMatch(leadAnchor, /禁结尾反问要不要办/);
  const ceoSys = buildRoleSystemPrompt({ role: ceo, directReports: [lead], cwd, paths: app.paths });
  assert.match(ceoSys, /顺带发现权限内缺陷或轻量收尾直接就地闭环/);
});
