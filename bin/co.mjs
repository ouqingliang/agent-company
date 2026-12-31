#!/usr/bin/env node
/**
 * Universal minimalist company CLI (`co`).
 * Works identically inside Codex CLI, Pi Agent (Gemini & Codex), and Gemini CLI.
 */
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { buildCompanyEnv, resolveCompanyPaths } from "../src/config/company-config.mjs";
import { getTaskReviews } from "../src/shared/task-reviews.mjs";
import {
  formatDocLintReport,
  lintDoc,
} from "../src/shared/doc-lint.mjs";

const BASE = process.env.AGENT_COMPANY_URL || "http://127.0.0.1:4310";
const AUTH_TOKEN = (process.env.AGENT_COMPANY_WORKER_TOKEN || process.env.AGENT_COMPANY_AUTH_TOKEN || "").trim();
const CALLER = process.env.AGENT_COMPANY_CALLER_ROLE || "owner";
const PARENT_TASK = process.env.AGENT_COMPANY_TASK_ID || null;
const CALLER_SESSION = (process.env.AGENT_COMPANY_SESSION_ID || "").trim() || null;
const DEPTH = Number(process.env.AGENT_COMPANY_DEPTH || 0);

function req(method, endpoint, body = null, onInformation = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(`${BASE}${endpoint}`);
    const transport = url.protocol === "https:" ? https : http;
    const payload = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const headers = { "Content-Type": "application/json" };
    if (CALLER) headers["X-Caller-Role"] = CALLER;
    if (AUTH_TOKEN) headers.Authorization = `Bearer ${AUTH_TOKEN}`;
    if (payload) headers["Content-Length"] = String(payload.length);

    const request = transport.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === "https:" ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        timeout: 0,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let data;
          try {
            data = raw ? JSON.parse(raw) : {};
          } catch {
            data = { error: raw || `HTTP ${res.statusCode}` };
          }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
          else reject(new Error(data.error || `HTTP ${res.statusCode}`));
        });
      }
    );
    request.setTimeout(0);
    if (onInformation) request.on("information", onInformation);
    request.on("error", reject);
    if (payload) request.write(payload);
    request.end();
  });
}

const BOOL_FLAGS = new Set([
  "--new",
  "--push",
  "--async",
  "--sync",
  "--wake",
  "--no-wake",
  "--silent",
  "--no-silent",
  "--no-notify",
  "--force",
  "--dry-run",
  "--pending",
  "--help",
  "-h",
  "--interrupt",
  "--queue",
  "--allow-long",
  "--external",
  "--interject",
  "--all",
  "--progress",
  "--wait",
  "--cancel",
  "--include-archive",
  "--children",
]);

const VAL_FLAGS = new Set([
  "--dir",
  "--file",
  "--title",
  "--commit",
  "--msg",
  "--role",
  "--parent",
  "--goal",
  "--status",
  "--context",
  "--options",
  "--barrier",
  "--count",
  "--mode",
  "--tier",
  "--runtime",
  "--provider",
  "--model",
  "--thinking",
  "--json",
  "--at",
  "--in",
  "--every",
  "--daily",
  "--when-file",
  "--notify",
  "--reason",
  "--task",
  "--run",
  "--session",
  "--new-topic",
  "--topic",
  "--lock",
  "--timeout",
  "--soft-timeout",
  "--verify",
  "--participants",
  "--temp-experts",
  "--host",
  "--rounds",
  "--ref-file",
  "--target-file",
  "--diff",
  "--perspectives",
  "--scope",
  "--limit",
  "--max-chars",
  "--profile",
  "--text",
  "--source",
  "--reply-user",
  "--reply-chat",
  "--source-msg-id",
  "--topic-title",
]);

const ALL_KNOWN_FLAGS = new Set([...BOOL_FLAGS, ...VAL_FLAGS]);

const UNKNOWN_FLAG_HINTS = {
  "--cwd": "--dir",
  "--workdir": "--dir",
  "--bg": "--async",
  "--background": "--async",
  "--detach": "--async",
  "--body": "--file",
  "--ref": "--ref-file",
  "--target": "--target-file",
};

const BUILTIN_COMMANDS = new Set([
  "meeting",
  "org",
  "decide",
  "report",
  "route-ceo",
  "delegate",
  "batch",
  "barrier",
  "schedule",
  "steer",
  "abort",
  "inbox",
  "task",
  "ask",
  "session",
  "mem",
  "role",
  "sync",
  "self-upgrade",
  "review",
  "doc-lint",
]);

const JSON_BOOL_COMMANDS = new Set(["mem", "decide", "task", "abort", "doc-lint"]);

const LONG_FLAG_RE = /^--+[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:=[\s\S]*)?$/;
const SHORT_FLAG_RE = /^-[a-zA-Z][a-zA-Z0-9_-]*(?:=[\s\S]*)?$/;

function isOptionLike(arg) {
  return typeof arg === "string" && (arg === "--" || LONG_FLAG_RE.test(arg) || SHORT_FLAG_RE.test(arg));
}

const SELF_UPGRADE_ALLOWED_FLAGS = new Set(["wait", "cancel", "commit", "msg", "force", "dryRun", "status", "help"]);

export function parseFlags(args, { jsonOutput = false, boolStatus = false } = {}) {
  const pos = [];
  const flags = {};
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (afterDoubleDash) {
      pos.push(a);
      continue;
    }
    if (a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (a === "--new") flags.newSession = true;
    else if (a === "--push") flags.push = true;
    else if (a === "--async") flags.async = true;
    else if (a === "--sync") flags.sync = true;
    else if (a === "--wake") flags.wakeCaller = true;
    else if (a === "--silent" || a === "--no-silent") flags.silent = a === "--silent";
    else if (a === "--no-wake") flags.noWake = true;
    else if (a === "--no-notify") flags.noNotify = true;
    else if (a === "--force") flags.force = true;
    else if (a === "--dry-run") flags.dryRun = true;
    else if (a === "--pending") flags.pending = true;
    else if (a === "--help" || a === "-h") flags.help = true;
    else if (a === "--interject") flags.interject = true;
    else if (a === "--interrupt") continue; // Legacy spelling of the default steer.
    else if (a === "--queue") flags.queue = true;
    else if (a === "--external") flags.external = true;
    else if (a === "--allow-long") flags.allowLong = true;
    else if (a === "--all") flags.all = true;
    else if (a === "--progress") flags.progress = true;
    else if (a === "--wait") flags.wait = true;
    else if (a === "--cancel") flags.cancel = true;
    else if (a === "--include-archive") flags.includeArchive = true;
    else if (a === "--children") flags.children = true;
    else if (a === "--json" && jsonOutput) flags.json = true;
    else if (a === "--status" && boolStatus) flags.status = true;
    else if (VAL_FLAGS.has(a)) {
      const next = args[i + 1];
      const isMissingValue = next === undefined || isOptionLike(next);
      if (a === "--goal") {
        if (!isMissingValue) i++;
        continue; // Consume the retired flag without swallowing following options.
      }
      const key = a.slice(2);
      const value = isMissingValue ? "" : args[++i];
      if (a === "--ref-file" || a === "--target-file" || a === "--lock") {
        if (isMissingValue) throw new Error(`参数 ${a} 缺少值`);
        (flags[key] ??= []).push(...(value.includes(",") ? value.split(",").map((s) => s.trim()) : [value]));
      } else if (key in flags && !String(flags[key]).trim()) {
        throw new Error(`参数 ${a} 缺少值或为空`);
      } else if (isMissingValue) {
        if (key in flags) throw new Error(`参数 ${a} 缺少值`);
        flags[key] = "";
      } else {
        flags[key] = value;
      }
    } else if (isOptionLike(a)) {
      const eqIdx = a.indexOf("=");
      const flagName = eqIdx === -1 ? a : a.slice(0, eqIdx);
      if (eqIdx !== -1 && ALL_KNOWN_FLAGS.has(flagName)) {
        const isBool =
          BOOL_FLAGS.has(flagName) ||
          (flagName === "--json" && jsonOutput) ||
          (flagName === "--status" && boolStatus);
        throw new Error(
          isBool
            ? `布尔参数 ${flagName} 不接受 "=" 赋值`
            : `参数 ${flagName} 不支持 "=" 写法，请改用 ${flagName} <值>`
        );
      }
      const hint = UNKNOWN_FLAG_HINTS[flagName];
      throw new Error(`未知参数: ${a}${hint ? `（请改用 ${hint}）` : ""}`);
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

export function formatOrgLine(e) {
  const sess = e.activeSession
    ? `sess:${e.activeSession.active_session_id.slice(0, 8)}(t${e.activeSession.turn_count})`
    : "no-sess";
  const active = Number(e.state?.activeCount || 0);
  const qCount = Number(e.state?.queuedCount || 0);
  const qHead = String(e.state?.queuedHead || "").trim();
  const queuePart = qCount > 0 ? ` | 排队:${qCount}${qHead ? ` (${qHead})` : ""}` : "";
  return `T${e.tier} ${e.id.padEnd(16)} [${(e.state?.status || "idle").padEnd(7)}] ->${e.reportsTo.padEnd(14)} ${sess} | ${
    e.state?.currentActivity || ""
  }${active > 1 ? ` | 并发:${active}` : ""}${queuePart} | 连续异常 ${e.state?.consecutiveErrors ?? 0} 次`;
}

const __filename = fileURLToPath(import.meta.url);
const invokedPath = process.argv[1] && fs.existsSync(process.argv[1]) ? fs.realpathSync(process.argv[1]) : "";
const isCliEntry =
  invokedPath === __filename || invokedPath === path.join(path.dirname(__filename), "co");

const docLintUsage = 'co doc-lint [<文件>|-] [--file <文件>] [--text "<正文>"] [--external] [--allow-long] [--max-chars <N>] [--profile proposal|repo-doc] [--json]';
const decideListUsage = "co decide list [--pending|--status pending|confirmed|dismissed] [--limit N] [--json]";
const reportUsage = 'co report ("<正文>" | --file <path>) [--title "<标题>"] [--progress]';
const routeCeoUsage = 'co route-ceo <sessionId> ("<msg>" | --file <path>) [--source feishu_cli] [--reply-user <openId>] [--reply-chat <chatId>] [--source-msg-id <om_...>] [--dir <p>] [--wait]';
const delegateUsage = 'co delegate <roleId> ("<task>" | --file <path>) [--ref-file <原件，可重复>] [--tier fast|milestone] [--dir <p>] [--session <id>|--new-topic "<标题>"] [--lock <tag>] [--barrier <id>] [--new] [--async|--sync] [--wake|--no-wake] [--soft-timeout <d>] [--verify "<cmd>"]（含反引号/$/多行改用 --file）';
const scheduleAddUsage = 'co schedule add <roleId> ("<task>" | --file <path>) (--at ... | --in ... | --every ... | --daily HH:MM) [--when-file <path>] [--notify <roleId>] [--title ...] [--dir <p>] [--session <id>] [--new] [--silent|--no-silent]';
const batchUsage = 'co batch (--file <tasks.json> | --json \'<json>\') [--title "<批次标题>"] [--tier fast|milestone] [--dir <p>] [--session <id>|--new-topic "<标题>"] [--lock <tag>] [--ref-file <默认原件，可重复>] [--mode all_or_any_fail|all_settled|each_done|first_hit] [--soft-timeout <d>] [--verify "<cmd>"]';
const meetingUsage = `  co meeting start "<议题>" --participants "岗位:视角,岗位" [--host <岗位>] [--temp-experts "专家,专家"] [--rounds 2] [--ref-file <路径>] [--dir <目录>] [--sync]
  co meeting list [--status <状态>] | show <id> | say <id> "<发言>" [--interject] | close <id> | abort <id>`;

function printUsage() {
  console.log(`Usage:
  co org                                                       查看全员状态与常驻会话
  ${decideListUsage}
  co decide "<title>" --context "<人话写清前因后果、选项差异与风险，禁堆哈希/路径>" [--options "A|B"]   (CEO 向老板发起确认)
  ${reportUsage} (仅 CEO 向老板推送正式汇报或阶段短回执)
  ${routeCeoUsage} (仅 CEO 将老板消息按 owner_chat 等价权限路由到目标 CEO 话题)
  ${delegateUsage}
  co review "<验收要求>" [--file <要求文件>] [--dir <目录>] [--diff <git范围>] [--ref-file <原件，可重复>] [--target-file <交付文件，可重复>] [--perspectives "视角1,视角2"] [--runtime <rt>] [--model <m>] [--timeout <秒>] [--tier fast|milestone]（取材时向标准错误输出任务 ID，放行退出 0，打回退出 2）
${meetingUsage}
  ${scheduleAddUsage}
  co schedule list [--all | --status pending|fired|cancelled|failed]（默认活跃派单及内置周期） | get <id> | cancel <id>
  ${batchUsage}
  co barrier list | <barrierId> | create "<标题>" [--count <N>] [--mode ...] | seal <barrierId>
  co steer <roleId> "<写清客观原因与新指令>" [--task <taskId>] [--session <id>] [--queue]  立即打断并保会话纠偏（禁拿「老板拍板」替代因果；加 --queue 则等本轮跑完再执行）
  co abort <roleId> [--task <taskId>] [--run <runId>] [--session <id>] [--reason "..."]  默认级联止损其名下在途后代子任务树（--task 可撤回排队任务）
  co abort --children [--task <parentTaskId>] [--reason "..."]  一键级联中止名下全部在途子任务树（不中止调用者自身）
  co abort ephemeral-reviewer [--task <taskId>] [--reason "..."]  中止指定审阅或调用者有权中止的全部审阅
  co inbox [list|read <id>|ack <id,...|routine>] [--status ...]  查看或核销 CEO 收件箱
  co inbox notices                                             查看当前岗位的定向系统提醒
  co task <taskId> | list | children|mine [--parent <taskId>] [--role <roleId>] [--all] [--json]  查询任务与名下子任务树
  co ask <roleId> "<question>" [--dir <p>] [--session <id>] [--async] [--reason blocked]
  co session list [roleId] [--all] | new <roleId> [reason] [--topic "<标题>"] [--dir <p>] [--lock <tag>] | archive <sessionId> | unarchive <sessionId>
  co mem log "<note>"                                          写入独立记忆仓今日流水
  co mem search "<关键词>" [--limit N] [--scope all|topics|journal|archive|skills|experiments|projects|workspaces] [--json]
  ${docLintUsage}  对外共享稿加 --external 校验内网 IP 与公司脱敏规则
  co role hire '<json>' | update <id> '<json>' | delete <id> | reset <id>
  co sync [code|company] [--push] [--msg "<commit>"]           双仓 Git/GitHub 同步
  co self-upgrade [--wait] [--status|--cancel] [--commit "<msg>"] [--force] [--dry-run]  RSI 平台代码安全自升级（支持 0-Token 等空闲队列）
  co <扩展命令> [...]                                           自动发现并执行 <companyDir>/tools/co-<扩展命令>.mjs`);
}

function readTextFile(file) {
  return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

function assertFileFlag(file) {
  if (file !== undefined && !String(file).trim()) {
    throw new Error("--file 需要指定文件路径");
  }
}

function resolveExclusiveContent(text, file, { trim = false } = {}) {
  assertFileFlag(file);
  if (file !== undefined && text.trim()) {
    throw new Error("--file 与位置参数正文不能同时使用，请只保留其一");
  }
  if (file !== undefined) {
    const content = readTextFile(file);
    return trim ? content.trim() : content;
  }
  return trim ? text.trim() : text;
}

function delegationCwd(value) {
  return typeof value === "string" && value.trim() ? path.resolve(value) : value ?? null;
}

function printReviews(reviews) {
  for (const r of reviews) console.log(`\n[${r.verdict}] ${r.perspective}\n${r.text || ""}`);
}

if (isCliEntry) await main();

async function main() {
const [, , cmd, ...rest] = process.argv;

try {
  const paths = resolveCompanyPaths({ codeDir: path.resolve(path.dirname(__filename), "..") });
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage();
    process.exit(0);
  }
  if (!BUILTIN_COMMANDS.has(cmd)) {
    const extScript = /^[a-z0-9][a-z0-9-]{0,47}$/.test(cmd) && paths.companyDir
      ? path.join(paths.companyDir, "tools", `co-${cmd}.mjs`)
      : null;
    if (extScript && fs.lstatSync(extScript, { throwIfNoEntry: false })?.isFile()) {
      const child = spawnSync(process.execPath, [extScript, ...rest], {
        cwd: process.cwd(),
        env: buildCompanyEnv(paths),
        stdio: "inherit",
      });
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
      return;
    }
    throw new Error(`未知子命令: ${cmd}`);
  }
  if (cmd === "self-upgrade") {
    const legacyIdx = rest.findIndex((a) => a === "--" || a === "--goal" || a === "--interrupt");
    if (legacyIdx !== -1 && rest[legacyIdx] !== "--") {
      throw new Error(`self-upgrade 不支持参数 ${rest[legacyIdx]}`);
    }
  }
  const { pos, flags } = parseFlags(rest, {
    jsonOutput: JSON_BOOL_COMMANDS.has(cmd),
    boolStatus: cmd === "self-upgrade",
  });
  if (flags.help) {
    if (cmd === "meeting") console.log(meetingUsage);
    else printUsage();
    process.exit(0);
  }

  if (cmd === "meeting") {
    const [action, arg, ...message] = pos;
    const base = "/api/meetings";
    const endpoint = base + "/" + encodeURIComponent(arg || "");
    let result;
    if (action === "start") {
      result = await req("POST", base, { topic: pos.slice(1).join(" "), hostRole: flags.host,
        participants: flags.participants, tempExperts: flags["temp-experts"], rounds: flags.rounds,
        refFiles: flags["ref-file"], cwd: flags.dir, callerCwd: process.cwd(), sync: flags.sync });
      if (flags.sync) result = await req("GET", base + "/" + result.meeting.id + "?wait=1");
    } else if (action === "list") {
      result = await req("GET", base + (flags.status ? "?status=" + encodeURIComponent(flags.status) : ""));
    } else if (action === "show" && arg) {
      result = await req("GET", endpoint);
    } else if (action === "say" && arg) {
      result = await req("POST", endpoint + (flags.interject ? "/interject" : "/say"), { content: message.join(" ") });
    } else if (["abort", "close"].includes(action) && arg) {
      result = await req("POST", endpoint + "/" + action, { reason: flags.reason });
    } else throw new Error("请使用 co meeting --help 查看会议命令");
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (cmd === "org") {
    const data = await req("GET", "/api/state");
    for (const e of data.employees) {
      console.log(formatOrgLine(e));
    }
    process.exit(0);
  }

  if (cmd === "decide") {
    if (pos[0] === "list") {
      if (flags.pending && flags.status !== undefined && flags.status !== "pending") {
        throw new Error("--pending 与 --status 冲突，同时使用时状态须为 pending");
      }
      if (pos.length > 1) throw new Error(`用法: ${decideListUsage}`);
      const status = flags.pending ? "pending" : (flags.status || "");
      const params = new URLSearchParams();
      if (status) params.set("status", status);
      if (flags.limit !== undefined) params.set("limit", flags.limit);
      const out = await req("GET", "/api/decisions" + (params.size ? `?${params}` : ""));
      let output;
      if (flags.json) output = JSON.stringify(out, null, 2);
      else if (!out.decisions?.length) output = status ? `(暂无状态为 ${status} 的决策卡片)` : "(暂无决策卡片)";
      else output = out.decisions.map(d => `[${d.status}] ${d.id} | ${d.title}`).join("\n");
      await new Promise(resolve => process.stdout.write(output + "\n", resolve));
      process.exit(0);
    }
    const title = pos.join(" ").trim();
    if (!title) throw new Error('用法: co decide "<问题标题>" --context "<背景与建议>" [--options "A|B"]');
    const options = flags.options ? flags.options.split("|").map((s) => s.trim()).filter(Boolean) : [];
    const out = await req("POST", "/api/decisions", {
      title,
      context: flags.context || title,
      options,
      createdBy: CALLER,
      sessionId: flags.session || CALLER_SESSION,
    });
    console.log(`已向老板发起待确认卡片 ${out.decision.id}: ${out.decision.title}`);
    process.exit(0);
  }

  if (cmd === "route-ceo") {
    const [sessionId, ...msgParts] = pos;
    const message = resolveExclusiveContent(msgParts.join(" "), flags.file, { trim: true });
    if (!sessionId || !message) {
      throw new Error(`用法: ${routeCeoUsage}`);
    }
    const out = await req("POST", "/api/ceo/route-session", {
      callerRole: CALLER,
      sessionId: String(sessionId).trim(),
      message,
      ...(flags.source !== undefined ? { source: flags.source } : {}),
      ...(flags["reply-user"] !== undefined ? { replyUserId: flags["reply-user"] } : {}),
      ...(flags["reply-chat"] !== undefined ? { replyChatId: flags["reply-chat"] } : {}),
      ...(flags["source-msg-id"] !== undefined ? { sourceMessageId: flags["source-msg-id"] } : {}),
      ...(flags["topic-title"] !== undefined ? { topicTitle: flags["topic-title"] } : {}),
      ...(flags.dir !== undefined ? { cwd: delegationCwd(flags.dir) } : {}),
      wait: Boolean(flags.wait),
    });
    console.log(
      `已路由老板消息至 CEO 会话 ${out.sessionId}（话题: ${out.topicTitle || "?"}${
        out.replyChannel ? `, 回传: ${out.replyChannel}` : ""
      }${out.task?.id ? `, task=${out.task.id}` : ""}）`
    );
    process.exit(0);
  }

  if (cmd === "report") {
    const content = resolveExclusiveContent(pos.join(" "), flags.file);
    if (!content.trim()) {
      throw new Error(`用法: ${reportUsage}`);
    }
    const out = await req("POST", "/api/ceo/report", {
      content,
      title: flags.title || "",
      taskId: PARENT_TASK,
      sessionId: flags.session || CALLER_SESSION,
      progress: Boolean(flags.progress),
    });
    console.log(
      `${flags.progress ? "已向老板推送阶段短回执" : "已向老板推送正式汇报"} (id=${out.message?.id || "?"}${flags.title ? `, title=${flags.title}` : ""})`
    );
    process.exit(0);
  }

  if (cmd === "delegate") {
    const [to, ...msgParts] = pos;
    const description = resolveExclusiveContent(msgParts.join(" "), flags.file, { trim: true });
    if (!to || !description) {
      throw new Error(`用法: ${delegateUsage}`);
    }
    const barrierId = flags.barrier || null;
    // Company roles (CEO & T2 leads) default to async + auto-wake so managers never block waiting on subordinate work;
    // pass --sync explicitly for short 1-2m tasks.
    const defaultAsyncForRole = CALLER !== "owner" && !flags.sync;
    const isAsync = barrierId ? true : flags.sync ? false : Boolean(flags.async || defaultAsyncForRole);
    const wakeCaller = barrierId ? false : flags.noWake ? false : Boolean(flags.wakeCaller || defaultAsyncForRole);
    const out = await req("POST", "/api/internal/delegate", {
      fromRole: CALLER,
      toRole: to,
      tier: flags.tier,
      title: flags.title || description.slice(0, 50),
      description,
      cwd: delegationCwd(flags.dir),
      callerCwd: process.cwd(),
      callerSessionId: CALLER_SESSION,
      targetSessionId: flags.session || null,
      newTopic: flags["new-topic"] || "",
      resourceLocks: flags.lock || [],
      newSession: Boolean(flags.newSession),
      parentTaskId: PARENT_TASK,
      depth: DEPTH,
      async: isAsync,
      sync: Boolean(flags.sync),
      wakeCaller,
      barrierId,
      refFiles: flags["ref-file"],
      timeout: flags.timeout,
      softTimeout: flags["soft-timeout"],
      verify: flags.verify,
    });
    if (out.async) {
      console.log(
        `已异步派单给 ${out.toRole} | taskId=${out.taskId}${out.barrierId ? ` | barrierId=${out.barrierId}` : ""} | status=${out.status}（${
          out.barrierId
            ? `已纳入聚合屏障 ${out.barrierId}，批次触发后统一唤醒你`
            : `完成后自动${wakeCaller ? "唤醒你审阅并继续推进" : "回推 CEO 收件箱"}`
        }；可用 \`co task ${out.taskId}\` 查看进度与结果）`
      );
    } else {
      console.log(out.text || JSON.stringify(out));
    }
    process.exit(0);
  }

  if (cmd === "batch") {
    assertFileFlag(flags.file);
    if (flags.json !== undefined && !String(flags.json).trim()) {
      throw new Error("--json 需要指定 JSON 内容");
    }
    const posJson = pos.join(" ").trim();
    const sources = [flags.file !== undefined, flags.json !== undefined, Boolean(posJson)].filter(Boolean).length;
    if (sources > 1) {
      throw new Error("--file、--json 与位置参数 JSON 不能同时使用，请只保留其一");
    }
    let rawSpec = null;
    if (flags.file !== undefined) {
      rawSpec = JSON.parse(readTextFile(flags.file));
    } else if (flags.json !== undefined) {
      rawSpec = JSON.parse(String(flags.json).replace(/^\uFEFF/, ""));
    } else if (posJson) {
      rawSpec = JSON.parse(posJson);
    } else {
      throw new Error(`用法: ${batchUsage}`);
    }
    const tasks = Array.isArray(rawSpec) ? rawSpec : rawSpec?.tasks;
    if (!Array.isArray(tasks) || tasks.length === 0) {
      throw new Error("batch JSON 必须为非空任务数组，或包含非空 tasks 数组字段");
    }
    const out = await req("POST", "/api/internal/delegate-batch", {
      fromRole: CALLER,
      callerSessionId: CALLER_SESSION,
      targetSessionId: flags.session || null,
      newTopic: flags["new-topic"] || "",
      resourceLocks: flags.lock || [],
      title: flags.title || (!Array.isArray(rawSpec) ? rawSpec?.title : "") || "",
      triggerMode: flags.mode || (!Array.isArray(rawSpec) ? rawSpec?.triggerMode || rawSpec?.mode : undefined),
      notifyOwner: flags.noNotify ? false : !Array.isArray(rawSpec) ? rawSpec?.notifyOwner : undefined,
      cwd: delegationCwd(flags.dir ?? rawSpec?.cwd ?? rawSpec?.dir),
      callerCwd: process.cwd(),
      parentTaskId: PARENT_TASK,
      depth: DEPTH,
      tasks: tasks.map((item) => {
        if (!item || typeof item !== "object") return item;
        const { cwd, dir, objectiveId, goal, ...task } = item;
        if (cwd == null && dir == null) return task;
        return { ...task, cwd: delegationCwd(cwd ?? dir) };
      }),
      tier: flags.tier ?? rawSpec?.tier,
      refFiles: flags["ref-file"] ?? rawSpec?.refFiles,
      timeout: flags.timeout,
      softTimeout: flags["soft-timeout"],
      verify: flags.verify,
    });
    console.log(
      `已创建多部门并行批次 | barrierId=${out.barrierId} | mode=${out.barrier?.trigger_mode} | tasks=${out.tasks.length}`
    );
    for (const t of out.tasks) {
      console.log(`  - ${t.taskId} -> ${t.toRole} | ${t.title}`);
    }
    console.log(`批次全部完成或任一失败时将自动聚合各下属结果并唤醒你；请立即结束当前回合释放会话以接收回调，勿在本回合长跑阻塞；查询：\`co barrier ${out.barrierId}\``);
    process.exit(0);
  }

  if (cmd === "barrier") {
    const sub = pos[0] || "list";
    if (sub === "list") {
      const { barriers } = await req("GET", "/api/barriers");
      for (const b of barriers || []) {
        const c = b.counts || {};
        console.log(
          `[${String(b.status || "").toUpperCase()}] ${b.id} | ${b.title} | caller:${b.caller_role} | ${c.done || 0}/${c.total || 0} done, ${c.failed || 0} failed${
            b.trigger_reason ? ` | trigger:${b.trigger_reason}` : ""
          }`
        );
      }
      process.exit(0);
    }
    if (sub === "create") {
      const title = pos.slice(1).join(" ").trim() || flags.title || "多部门并行批次";
      const out = await req("POST", "/api/barriers", {
        callerRole: CALLER,
        callerSessionId: CALLER_SESSION,
        parentTaskId: PARENT_TASK,
        title,
        triggerMode: flags.mode || undefined,
        expectedCount: flags.count ? Number(flags.count) : 0,
        notifyOwner: flags.noNotify ? false : undefined,
      });
      console.log(
        `已创建聚合屏障 | barrierId=${out.barrierId} | status=${out.barrier.status} | expected=${out.barrier.expected_count} | mode=${out.barrier.trigger_mode}`
      );
      process.exit(0);
    }
    if (sub === "seal") {
      const id = pos[1];
      if (!id) throw new Error("用法: co barrier seal <barrierId>");
      const out = await req("POST", `/api/barriers/${encodeURIComponent(id)}/seal`, {
        callerRole: CALLER,
        expectedCount: flags.count ? Number(flags.count) : undefined,
      });
      console.log(
        `已封口聚合屏障 | barrierId=${out.barrier.id} | status=${out.barrier.status} | triggered=${out.triggered}${
          out.triggerReason ? ` (${out.triggerReason})` : ""
        }`
      );
      process.exit(0);
    }
    const { barrier, tasks } = await req("GET", `/api/barriers/${encodeURIComponent(sub)}`);
    const c = barrier.counts || {};
    console.log(`Barrier: ${barrier.id}`);
    console.log(`Title: ${barrier.title}`);
    console.log(`Status: ${barrier.status} (mode=${barrier.trigger_mode}, sealed=${barrier.sealed})`);
    console.log(`Caller: ${barrier.caller_role} | NotifyOwner: ${barrier.notify_owner}`);
    console.log(`Progress: done=${c.done || 0} failed=${c.failed || 0} running=${c.running || 0} queued=${c.queued || 0} / total=${c.total || 0} (expected=${c.expected || 0})`);
    if (barrier.trigger_reason) console.log(`TriggerReason: ${barrier.trigger_reason}`);
    if (barrier.owner_message_id) console.log(`OwnerMessageId: ${barrier.owner_message_id}`);
    if (tasks?.length) {
      console.log("\nTasks:");
      for (const t of tasks) {
        console.log(`  - [${String(t.status || "").toUpperCase()}] ${t.id} -> ${t.assigned_to} | ${t.title}`);
      }
    }
    if (barrier.summary) {
      console.log(`\nSummary:\n${barrier.summary}`);
    }
    process.exit(0);
  }

  if (cmd === "schedule") {
    const sub = pos[0] || "list";
    const scheduleExtras = (j) => {
      const parts = [
        j.target_session_id && `session=${j.target_session_id}`,
        j.watch_file && `whenFile=${j.watch_file}`,
        j.notify_role && `notify=${j.notify_role}${j.notify_session_id ? `(${j.notify_session_id})` : ""}`,
      ].filter(Boolean);
      return parts.length ? ` | ${parts.join(" | ")}` : "";
    };
    if (sub === "add") {
      const [toRole, ...msgParts] = pos.slice(1);
      const description = resolveExclusiveContent(msgParts.join(" "), flags.file, { trim: true });
      if (!toRole || !description) {
        throw new Error(`用法: ${scheduleAddUsage}`);
      }
      const resolvedDir = delegationCwd(flags.dir);
      let watchFile;
      if (flags["when-file"] !== undefined) {
        const rawWatch = flags["when-file"];
        const hasDotDot = typeof rawWatch === "string" && rawWatch.split(/[\\/]+/).includes("..");
        watchFile = !hasDotDot && rawWatch && !path.isAbsolute(rawWatch)
          ? path.resolve(resolvedDir || process.cwd(), rawWatch)
          : rawWatch;
      }
      const out = await req("POST", "/api/schedules", {
        toRole,
        title: flags.title || description.slice(0, 50),
        description,
        cwd: resolvedDir,
        callerSessionId: CALLER_SESSION,
        targetSessionId: flags.session || null,
        parentTaskId: PARENT_TASK,
        watchFile,
        notifyRole: flags.notify,
        newSession: Boolean(flags.newSession),
        at: flags.at,
        in: flags.in,
        every: flags.every,
        silent: flags.silent,
        daily: flags.daily,
      });
      const j = out.job;
      console.log(`已创建定时派单 ${j.id} | ${j.from_role} -> ${j.to_role} | type=${j.schedule_type} | runAt=${j.run_at}${scheduleExtras(j)}`);
      if (out.watchFileExists) {
        console.log(`⚠️ 提示：监听文件 ${j.watch_file} 当前已存在，将在下一次调度 tick 立即触发。`);
      }
      process.exit(0);
    }
    if (sub === "list") {
      const status = flags.status?.toLowerCase() || (flags.all ? "" : "pending");
      const params = new URLSearchParams({ limit: "200" });
      if (status) params.set("status", status);
      const page = await req("GET", `/api/schedules?${params}`);
      const { jobs, periodic = [] } = page;
      let more = page.hasMore;
      while (more) {
        params.set("offset", String(jobs.length));
        const next = await req("GET", `/api/schedules?${params}`);
        jobs.push(...next.jobs);
        more = next.hasMore && next.jobs.length > 0;
      }
      const cycles = flags.status ? [] : periodic;
      for (const p of cycles) {
        const plan = p.dailyTimes?.join(", ") || p.dailyTime || `${p.intervalSec}s`;
        console.log(`[PERIODIC] ${p.id} | ${p.roleId} | ${plan} | next=${p.nextRunAt || "—"} | last=${p.lastFiredAt || "—"} | ${p.name}`);
      }
      if (!jobs?.length && !cycles.length) {
        console.log("(暂无定时派单)");
        process.exit(0);
      }
      for (const j of jobs) {
        console.log(`[${String(j.status || "").toUpperCase()}] ${j.id} | ${j.from_role} -> ${j.to_role} | ${j.schedule_type} | runAt=${j.run_at}${scheduleExtras(j)} | ${j.title}`);
      }
      process.exit(0);
    }
    if (sub === "get") {
      const id = pos[1];
      if (!id) throw new Error("用法: co schedule get <id>");
      const { job } = await req("GET", `/api/schedules/${encodeURIComponent(id)}`);
      console.log(`Job: ${job.id}`);
      console.log(`Status: ${job.status}`);
      console.log(`Route: ${job.from_role} -> ${job.to_role}`);
      if (job.caller_session_id) console.log(`CallerSession: ${job.caller_session_id}`);
      if (job.target_session_id) console.log(`TargetSession: ${job.target_session_id}`);
      if (job.notify_role) console.log(`NotifyRole: ${job.notify_role}`);
      if (job.notify_session_id) console.log(`NotifySession: ${job.notify_session_id}`);
      if (job.watch_file) console.log(`WatchFile: ${job.watch_file}`);
      console.log(`Type: ${job.schedule_type}${job.interval_sec ? ` (${job.interval_sec}s)` : ""}${job.daily_time ? ` (${job.daily_time})` : ""}`);
      console.log(`RunAt: ${job.run_at}`);
      console.log(`FireCount: ${job.fire_count}`);
      if (job.last_task_id) console.log(`LastTaskId: ${job.last_task_id}`);
      if (job.last_error) console.log(`LastError: ${job.last_error}`);
      console.log(`Title: ${job.title}`);
      console.log(`\nDescription:\n${job.description}`);
      process.exit(0);
    }
    if (sub === "cancel") {
      const id = pos[1];
      if (!id) throw new Error("用法: co schedule cancel <id>");
      const out = await req("POST", `/api/schedules/${encodeURIComponent(id)}/cancel`, { callerRole: CALLER });
      console.log(`已取消定时派单 ${out.job.id} [${out.job.status}]`);
      process.exit(0);
    }
    throw new Error("用法: co schedule add | list | get | cancel");
  }

  if (cmd === "steer") {
    const roleId = pos[0];
    const message = pos.slice(1).join(" ").trim();
    if (!roleId || !message) {
      throw new Error('用法: co steer <roleId> "<纠偏指令>" [--task <taskId>] [--session <id>] [--queue]');
    }
    if (flags.task !== undefined && !String(flags.task).trim()) {
      throw new Error("--task 需要指定任务 ID");
    }
    const out = await req("POST", `/api/roles/${encodeURIComponent(roleId)}/steer`, {
      requestedBy: CALLER,
      message,
      taskId: flags.task || null,
      sessionId: flags.session || null,
      callerSessionId: CALLER_SESSION,
      queue: Boolean(flags.queue),
      deliveryMode: flags.mode || null,
    });
    const modeLabel = out.interrupted
      ? "已打断并保会话抢占纠偏"
      : out.queued
      ? "已排队顺延保会话纠偏"
      : "已保会话立即下发纠偏";
    const prunedNote = out.supersededCount > 0 ? `，清理过时排队 ${out.supersededCount} 条` : "";
    console.log(
      `${modeLabel} -> ${out.roleId}${out.preservedSessionId ? ` (session=${String(out.preservedSessionId).slice(0, 12)})` : ""}${prunedNote}`
    );
    process.exit(0);
  }

  if (cmd === "abort") {
    if (flags.children) {
      if (pos.length > 1) throw new Error('用法: co abort --children [roleId] [--task <parentTaskId>] [--reason "止损原因"]');
      if (flags.task !== undefined && !flags.task.trim()) throw new Error("--task 需要指定父任务 ID");
      if (flags.role !== undefined && !flags.role.trim()) throw new Error("--role 需要指定岗位 ID");
      const out = await req("POST", "/api/tasks/abort-children", {
        requestedBy: CALLER,
        parentTaskId: flags.task || null,
        currentTaskId: PARENT_TASK,
        roleId: pos[0] || flags.role || null,
        reason: flags.reason || `由 ${CALLER} 一键级联止损名下子任务`,
      });
      if (flags.json) {
        console.log(JSON.stringify(out, null, 2));
      } else if (out.abortedCount > 0) {
        const skipNote = out.skippedIndependentTaskIds?.length
          ? `（保留独立任务 ${out.skippedIndependentTaskIds.length} 项）`
          : "";
        console.log(
          `已级联中止名下在途子任务 ${out.abortedCount} 项 (${out.abortedTaskIds.join(", ")}) (by ${out.requestedBy}): ${out.reason}${skipNote}`
        );
      } else {
        const skipNote = out.skippedIndependentTaskIds?.length
          ? `（名下有 ${out.skippedIndependentTaskIds.length} 项独立任务未受影响）`
          : "";
        console.log(`当前名下没有可中止的在途子任务${skipNote}`);
      }
      process.exit(0);
    }
    const roleId = pos[0];
    if (pos.length !== 1) throw new Error('用法: co abort <roleId> [--task <taskId>] [--run <runId>] [--session <sessionId>] [--reason "止损原因"] 或 co abort --children [--task <parentTaskId>] [--reason "..."]');
    if (flags.task !== undefined && !flags.task.trim()) throw new Error("--task 需要指定任务 ID");
    if (flags.run !== undefined && !flags.run.trim()) throw new Error("--run 需要指定运行 ID");
    if (flags.session !== undefined && !flags.session.trim()) throw new Error("--session 需要指定会话 ID");
    const out = await req("POST", `/api/roles/${encodeURIComponent(roleId)}/abort`, {
      requestedBy: CALLER,
      reason: flags.reason || `由 ${CALLER} 手动止损中止`,
      taskId: flags.task, runId: flags.run, ...(flags.session !== undefined ? { sessionId: flags.session } : {}),
    });
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
      process.exit(0);
    }
    const cascadeSuffix = out.cascadedCount > 0
      ? `；级联中止子任务 ${out.cascadedCount} 项 (${out.cascadedTaskIds.join(", ")})`
      : "";
    const primaryIds = Array.isArray(out.primaryTaskIds) && out.primaryTaskIds.length
      ? ` [${out.primaryTaskIds.join(", ")}]`
      : "";
    console.log(
      out.queued
        ? `已撤回 ${out.roleId} 排队任务 ${out.taskId} (by ${out.requestedBy}): ${out.reason}${cascadeSuffix}`
        : out.aborted
        ? out.primaryCount > 0
          ? `已中止 ${out.roleId} 当前运行任务${out.primaryCount > 1 ? `（主任务 ${out.primaryCount} 项）` : ""}${primaryIds} (by ${out.requestedBy}): ${out.reason}${cascadeSuffix}`
          : `已级联中止 ${out.roleId} 名下在途子任务 ${out.cascadedCount} 项 (${out.cascadedTaskIds.join(", ")}) (by ${out.requestedBy}): ${out.reason}`
        : `未中止 ${out.roleId}: ${out.reason || "当前无在途任务"}`
    );
    process.exit(0);
  }

  if (cmd === "inbox") {
    const sub = pos[0] || "list";
    if (sub === "notices") {
      const { messages } = await req("GET", "/api/internal/notices");
      for (const msg of messages) console.log(`#${msg.id} [${msg.created_at}] ${msg.content}`);
      return;
    }
    if (sub === "read") {
      const id = pos[1];
      if (!id) throw new Error("用法: co inbox read <id>");
      const { item } = await req("GET", `/api/ceo-inbox/${encodeURIComponent(id)}`);
      console.log(`#${item.id} [${item.priority}/${item.status}] from=${item.from_role} | ${item.created_at}`);
      if (item.task_id) console.log(`Task: ${item.task_id}`);
      console.log(`Title: ${item.title}\n\n${item.summary}`);
      process.exit(0);
    }
    if (sub === "ack") {
      const targetArgs = pos.slice(1);
      if (!targetArgs.length) throw new Error("用法: co inbox ack <id,...|routine>");
      if (targetArgs.length === 1 && targetArgs[0] === "routine") {
        const out = await req("POST", "/api/ceo-inbox/archive", {});
        console.log(`已归档常规未读收件箱 ${out.archivedCount} 条，剩余未读 ${out.unreadCount} 条`);
        process.exit(0);
      }
      const ids = targetArgs
        .flatMap((part) => String(part).split(","))
        .map((x) => Number(x.trim()))
        .filter((x) => Number.isInteger(x) && x > 0);
      if (!ids.length) throw new Error("用法: co inbox ack <id,...|routine>");
      const out = await req("POST", "/api/ceo-inbox/archive", { ids, includeUrgent: true });
      console.log(`已核销收件箱 ${out.archivedCount} 条，剩余未读 ${out.unreadCount} 条`);
      process.exit(0);
    }
    const statusParam = flags.status === "all" ? "" : flags.status || "unread";
    const qs = statusParam ? `?status=${encodeURIComponent(statusParam)}&limit=50` : "?limit=50";
    const { ceoInbox } = await req("GET", `/api/ceo-inbox${qs}`);
    if (!ceoInbox?.length) {
      console.log(`(暂无${statusParam ? ` ${statusParam}` : ""} 收件箱条目)`);
      process.exit(0);
    }
    for (const item of ceoInbox) {
      const preview = String(item.summary || "").replace(/\s+/g, " ").trim().slice(0, 80);
      console.log(`#${item.id} [${item.priority}/${item.status}] ${item.from_role} | ${item.title} | ${preview}`);
    }
    process.exit(0);
  }

  if (cmd === "task") {
    const id = pos[0];
    if (id === "children" || id === "mine") {
      if (flags.parent !== undefined && !flags.parent.trim()) throw new Error("--parent 需要指定父任务 ID");
      if (flags.role !== undefined && !flags.role.trim()) throw new Error("--role 需要指定岗位 ID");
      const params = new URLSearchParams();
      if (flags.parent) params.set("parent", flags.parent.trim());
      else if (flags.role) params.set("role", flags.role.trim());
      else {
        params.set("role", CALLER);
        if (PARENT_TASK) params.set("currentTaskId", PARENT_TASK);
      }
      if (flags.all) params.set("all", "1");
      const out = await req("GET", `/api/tasks/children?${params}`);
      if (flags.json) {
        console.log(JSON.stringify(out, null, 2));
        process.exit(0);
      }
      if (!out.tasks?.length) {
        console.log(flags.all ? "(名下暂无子任务记录)" : "(名下暂无在途子任务)");
        process.exit(0);
      }
      const fmtSec = (s) => {
        const n = Math.max(0, Math.floor(Number(s) || 0));
        if (n < 60) return `${n}s`;
        const m = Math.floor(n / 60);
        const rem = n % 60;
        if (m < 60) return rem ? `${m}m${rem}s` : `${m}m`;
        const h = Math.floor(m / 60);
        const rm = m % 60;
        return rm ? `${h}h${rm}m` : `${h}h`;
      };
      for (const t of out.tasks) {
        const indent = "  ".repeat(Math.min(6, Math.max(0, Number(t.treeDepth || 0))));
        const elapsed = fmtSec(t.elapsedSec);
        const tag = t.independent ? " [独立]" : "";
        console.log(`${indent}[${String(t.status || "").toUpperCase()}] ${t.id} | ${t.created_by} -> ${t.assigned_to} | ${t.title} | ${elapsed}${tag}`);
      }
      process.exit(0);
    }
    if (!id || id === "list") {
      const { tasks } = await req("GET", "/api/tasks");
      for (const t of (tasks || []).slice(0, 20)) {
        console.log(`[${String(t.status || "").toUpperCase()}] ${t.id} | ${t.created_by} -> ${t.assigned_to} | ${t.title}`);
      }
      process.exit(0);
    }
    const { task, latestRun } = await req("GET", `/api/tasks/${encodeURIComponent(id)}`);
    console.log(`Task: ${task.id}`);
    console.log(`Status: ${task.status}`);
    console.log(`Route: ${task.created_by} -> ${task.assigned_to}`);
    console.log(`Title: ${task.title}`);
    console.log(`Updated: ${task.updated_at}`);
    const bodyText =
      (latestRun?.output_text && latestRun.output_text.trim()) ||
      (latestRun?.error_text && `Error: ${latestRun.error_text.trim()}`) ||
      task.result_summary ||
      "";
    if (bodyText) {
      console.log(`\nResult:\n${bodyText}`);
    }
    printReviews(getTaskReviews(task));
    return;
  }

  if (cmd === "ask") {
    const [to, ...msgParts] = pos;
    const message = msgParts.join(" ").trim();
    if (!to || !message) throw new Error('用法: co ask <roleId> "<问题>" [--dir <目录>] [--async] [--reason blocked]');
    const out = await req("POST", "/api/internal/ask", {
      fromRole: CALLER,
      toRole: to,
      message,
      cwd: flags.dir ?? null,
      callerCwd: process.cwd(),
      callerSessionId: CALLER_SESSION,
      targetSessionId: flags.session || null,
      parentTaskId: PARENT_TASK,
      depth: DEPTH,
      async: Boolean(flags.async),
      reason: flags.reason,
    });
    if (out.duplicate) {
      console.log(`已复用协作询问 ${out.toRole || to} | taskId=${out.taskId} | status=${out.status}`);
    } else if (out.async) {
      console.log(`已异步询问 ${out.toRole || to} | taskId=${out.taskId} | status=${out.status || "queued"}`);
    } else {
      console.log(out.text || JSON.stringify(out));
    }
    process.exit(0);
  }

  if (cmd === "session") {
    const sub = pos[0] || "list";
    if (sub === "list") {
      const target = pos[1] || (CALLER === "owner" ? "ceo" : CALLER);
      const qs = flags.all ? "?includeArchived=1" : "";
      const out = await req("GET", `/api/roles/${encodeURIComponent(target)}/sessions${qs}`);
      if (!out.sessions?.length) {
        console.log(`(${target} 暂无会话)`);
      } else {
        for (const s of out.sessions) {
          const locks = s.activeLocks?.length ? ` | 锁:${s.activeLocks.join(",")}` : "";
          const summary = s.last_summary ? ` | ${s.last_summary}` : "";
          const model = s.modelRuntime ? ` | ${s.modelRuntime}/${s.modelId || ""}` : "";
          console.log(`${s.id} [${s.kind}/${s.status}/${s.runtimeStatus || "idle"}] ${s.title}${model}${s.cwd ? ` | cwd:${s.cwd}` : ""}${locks}${summary}`);
        }
      }
      process.exit(0);
    }
    if (sub === "new") {
      const target = pos[1];
      if (!target) throw new Error('用法: co session new <roleId> [原因] [--topic "<标题>"] [--dir <目录>] [--lock <tag>]');
      if (flags.topic) {
        const out = await req("POST", `/api/roles/${encodeURIComponent(target)}/sessions`, {
          title: flags.topic,
          cwd: delegationCwd(flags.dir) || "",
          resourceLocks: flags.lock || [],
          createdBy: CALLER,
          ...(flags.runtime !== undefined ? { runtime: flags.runtime } : {}),
          ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
          ...(flags.model !== undefined ? { model: flags.model } : {}),
          ...(flags.thinking !== undefined ? { thinking: flags.thinking } : {}),
        });
        console.log(JSON.stringify(out));
        process.exit(0);
      }
      const reason = pos.slice(2).join(" ") || `由 ${CALLER} 开启新会话`;
      const out = await req("POST", `/api/roles/${encodeURIComponent(target)}/new-session`, {
        resetBy: CALLER,
        reason,
        sessionId: flags.session || null,
      });
      console.log(JSON.stringify(out));
      process.exit(0);
    }
    if (sub === "archive" || sub === "unarchive") {
      const sessionId = pos[1];
      if (!sessionId) throw new Error(`用法: co session ${sub} <sessionId>`);
      const endpoint = flags.role
        ? `/api/roles/${encodeURIComponent(flags.role)}/sessions/${encodeURIComponent(sessionId)}`
        : `/api/sessions/${encodeURIComponent(sessionId)}`;
      const out = await req("PATCH", endpoint, {
        status: sub === "archive" ? "archived" : "active",
      });
      console.log(JSON.stringify(out));
      process.exit(0);
    }
    throw new Error('用法: co session list [roleId] [--all] | new <roleId> [reason] [--topic "<标题>"] | archive <sessionId> | unarchive <sessionId>');
  }

  if (cmd === "mem") {
    if (pos[0] === "search") {
      const params = new URLSearchParams({ q: pos.slice(1).join(" ") });
      if (flags.scope !== undefined) params.set("scope", flags.scope);
      if (flags.limit !== undefined) params.set("limit", flags.limit);
      if (flags.includeArchive) params.set("includeArchive", "1");
      const out = await req("GET", `/api/memory/search?${params}`);
      if (flags.json) console.log(JSON.stringify(out));
      else if (!out.results.length) console.log("没有找到匹配记录。");
      else for (const hit of out.results) {
        const statusTag = hit.status && hit.status !== "active"
          ? `|${hit.status}${hit.supersededBy ? `->${hit.supersededBy}` : ""}`
          : "";
        console.log(`[${hit.scope}${statusTag}] ${hit.path}:${hit.line}\n  ${hit.snippet}`);
      }
      process.exit(0);
    }
    if (pos[0] === "log") {
      const text = pos.slice(1).join(" ").trim();
      if (!text) throw new Error('用法: co mem log "<关键事实或经验>"');
      const out = await req("POST", "/api/memory/journal", { roleId: flags.role || CALLER, text });
      console.log(`已写入独立记忆仓 ${out.relPath}: ${out.line.trim()}`);
      process.exit(0);
    }
    throw new Error('用法: co mem search "<关键词>" | log "<关键事实或经验>"');
  }

  if (cmd === "role") {
    const sub = pos[0];
    if (sub === "hire") {
      const spec = JSON.parse(pos.slice(1).join(" "));
      const out = await req("POST", "/api/roles", { ...spec, callerRole: CALLER });
      console.log(`已新增岗位: ${out.role.id} (${out.role.name})`);
    } else if (sub === "update") {
      const id = pos[1];
      const patch = JSON.parse(pos.slice(2).join(" "));
      const detail = await req("GET", `/api/roles/${id}`);
      const out = await req("POST", "/api/roles", { ...detail.role, ...patch, id, callerRole: CALLER });
      console.log(`已更新岗位: ${out.role.id}`);
    } else if (sub === "reset") {
      const id = pos[1];
      if (!id) throw new Error("用法: co role reset <下属ID>");
      const { state } = await req("POST", `/api/roles/${encodeURIComponent(id)}/reset-breaker`, { callerRole: CALLER });
      console.log(`已重置 ${id} 的异常状态 [${state.status}]，连续异常 ${state.consecutiveErrors} 次`);
    } else if (sub === "delete") {
      await req("DELETE", `/api/roles/${pos[1]}`, { callerRole: CALLER });
      console.log(`已删除岗位: ${pos[1]}`);
    } else {
      throw new Error("用法: co role hire '<json>' | update <id> '<json>' | delete <id> | reset <id>");
    }
    process.exit(0);
  }

  if (cmd === "sync") {
    const repo = pos[0] || "company";
    const out = await req("POST", `/api/repos/${repo}/sync`, {
      requestedBy: CALLER,
      push: Boolean(flags.push),
      message: flags.msg || flags.commit || `sync ${repo} by ${CALLER}`,
    });
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }

  if (cmd === "self-upgrade") {
    const unsupported = Object.keys(flags).find((k) => !SELF_UPGRADE_ALLOWED_FLAGS.has(k));
    if (unsupported) {
      throw new Error(`self-upgrade 不支持参数 --${unsupported}`);
    }
    if (pos.length > 1 || (pos.length === 1 && pos[0] !== "status" && pos[0] !== "cancel")) {
      throw new Error('用法: co self-upgrade [--wait] [--status|--cancel] [--commit "<msg>"] [--force] [--dry-run]');
    }
    if (pos[0] === "status" || flags.status) {
      const out = await req("GET", "/api/system/upgrade");
      console.log(JSON.stringify(out, null, 2));
      process.exit(0);
    }
    if (pos[0] === "cancel" || flags.cancel) {
      const out = await req("POST", "/api/system/upgrade", {
        requestedBy: CALLER,
        cancel: true,
      });
      console.log(JSON.stringify(out, null, 2));
      process.exit(0);
    }
    const out = await req("POST", "/api/system/upgrade", {
      requestedBy: CALLER,
      commitMessage: flags.commit || flags.msg || `RSI self-upgrade by ${CALLER}`,
      force: Boolean(flags.force),
      dryRun: Boolean(flags.dryRun),
      waitForIdle: Boolean(flags.wait),
    });
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }

  if (cmd === "review") {
    if (flags.runtime !== undefined && !flags.runtime.trim()) throw new Error("--runtime 不能为空");
    if (flags.model !== undefined && !flags.model.trim()) throw new Error("--model 不能为空");
    assertFileFlag(flags.file);
    const requirement = [pos.join(" "), flags.file !== undefined ? readTextFile(flags.file) : null]
      .filter(Boolean)
      .join("\n\n")
      .trim();
    const out = await req("POST", "/api/internal/review", {
      callerRole: CALLER, requirement, tier: flags.tier, cwd: flags.dir || process.cwd(), callerCwd: process.cwd(), diffRange: flags.diff,
      refFiles: flags["ref-file"], targetFiles: flags["target-file"], perspectives: flags.perspectives,
      timeoutSec: flags.timeout,
      ...(flags.runtime !== undefined ? { runtime: flags.runtime.trim() } : {}),
      ...(flags.model !== undefined ? { model: flags.model.trim() } : {}),
    }, ({ headers }) => {
      const id = headers["x-review-task-id"];
      if (id) console.error(`审阅已登记，可用 co abort ephemeral-reviewer --task ${id} 定向中止`);
    });
    console.log(`VERDICT: ${out.verdict} (${out.taskId})`);
    printReviews(out.reviews);
    process.exitCode = out.passed ? 0 : 2;
  } else if (cmd === "doc-lint") {
    let maxChars = null;
    if (flags["max-chars"] !== undefined) {
      const parsed = Number(flags["max-chars"]);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error("--max-chars 必须为正整数");
      }
      maxChars = parsed;
    }
    assertFileFlag(flags.file);
    if (flags.text !== undefined && !String(flags.text).trim()) {
      throw new Error("--text 需要指定正文内容");
    }
    if (pos.length > 1) {
      throw new Error(`用法: ${docLintUsage}`);
    }
    const inputSources = [flags.text !== undefined, flags.file !== undefined, Boolean(pos[0])].filter(Boolean).length;
    if (inputSources > 1) {
      throw new Error("--text、--file 与位置参数路径不能同时使用，请只保留其一");
    }
    const target = flags.file || pos[0] || "";
    let content = "";
    let source = "";
    if (flags.text !== undefined) {
      content = flags.text;
      source = "<--text>";
    } else if (target === "-" || (!target && !process.stdin.isTTY)) {
      content = fs.readFileSync(0, "utf8").replace(/^\uFEFF/, "");
      source = "<stdin>";
    } else if (target) {
      content = readTextFile(target);
      source = target;
    } else {
      throw new Error(`用法: ${docLintUsage}`);
    }
    if (flags.profile !== undefined && !String(flags.profile).trim()) {
      throw new Error("--profile 仅支持 proposal | repo-doc");
    }
    const result = lintDoc(content, {
      maxChars: maxChars ?? undefined,
      allowLong: flags.allowLong,
      external: flags.external,
      profile: flags.profile,
      companyDir: paths.companyDir,
    });
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else console.log(formatDocLintReport(result, { source }));
    process.exitCode = result.ok ? 0 : 2;
  } else {
    throw new Error(`未知子命令: ${cmd}`);
  }
} catch (err) {
  console.error(`[co error] ${err.message}`);
  process.exit(1);
}
}
