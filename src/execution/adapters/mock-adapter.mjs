import fs from "node:fs";
import path from "node:path";
import { createAbortError } from "./process-utils.mjs";

export async function runMockWorker({
  role,
  prompt,
  cwd,
  sessionId = null,
  signal = null,
  onEvent = () => {},
  onLiveChannel = null,
}) {
  const start = Date.now();
  const sleep = (ms) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(createAbortError(signal.reason));
      const t = setTimeout(() => {
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(t);
        reject(createAbortError(signal.reason));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
    });
  const resolvedSessionId = sessionId || `mock-sess-${role.id}-${Date.now().toString(36)}`;

  const slowMatch = prompt.match(/__SIMULATE_SLOW(?:_MS:(\d+))?__/);
  if (slowMatch) {
    const delayMs = Math.min(Number(slowMatch[1] || 250), 5000);
    let channelActive = !prompt.includes("__NO_LIVE_CHANNEL__") && typeof onLiveChannel === "function";
    if (channelActive) {
      onLiveChannel({
        supportsSoftInject: true,
        inject(content) {
          if (!channelActive || signal?.aborted) {
            return { accepted: false };
          }
          const promise = (async () => {
            await sleep(10);
            return {
              text: `[${role.name}][sess=${resolvedSessionId}][soft_injected] ${String(content || "").trim()}`,
              sessionId: resolvedSessionId,
              inputTokens: 40,
              outputTokens: 20,
              durationMs: 10,
            };
          })();
          return { accepted: true, promise };
        },
      });
    }
    try {
      onEvent({ type: "status", summary: `慢任务模拟执行中 (${delayMs}ms)...` });
      await sleep(delayMs);
    } finally {
      if (channelActive) {
        channelActive = false;
        onLiveChannel(null);
      }
    }
  }

  if (prompt.includes("__SIMULATE_ERROR__")) {
    onEvent({ type: "status", summary: "执行中（故障注入）..." });
    await sleep(30);
    throw new Error("Simulated worker failure");
  }

  const repeatMatch = prompt.match(/__SIMULATE_REPEAT_LOOP(?::(\d+))?__/);
  if (repeatMatch) {
    const repeats = Math.min(Math.max(2, Number(repeatMatch[1] || 4)), 10);
    for (let i = 0; i < repeats; i += 1) {
      onEvent({ type: "tool", summary: "bash: retry failed check" });
      await sleep(5);
    }
  }

  const genericMatch = prompt.match(/__SIMULATE_GENERIC_TOOL_LOOP(?::(\d+))?__/);
  if (genericMatch) {
    const repeats = Math.min(Math.max(2, Number(genericMatch[1] || 5)), 12);
    for (let i = 0; i < repeats; i += 1) {
      onEvent({ type: "thinking", summary: "thinking..." });
      onEvent({ type: "tool", summary: "Antigravity 工具: edit_file" });
      onEvent({ type: "tool", summary: "Antigravity 工具: run_command" });
      await sleep(5);
    }
  }

  const fixMatch = prompt.match(/__SIMULATE_VERIFY_FIX_FILE:([^\s]+?)__/);
  if (fixMatch && prompt.includes("[VERIFY_RETRY]") && role.guardrails?.permissionMode !== "read-only") {
    const targetFile = path.isAbsolute(fixMatch[1]) ? fixMatch[1] : path.join(cwd || ".", fixMatch[1]);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, "fixed\n", "utf8");
  }

  onEvent({ type: "status", summary: `${role.name} (${sessionId ? "续接常驻会话" : "新会话"}) 分析中...` });
  await sleep(40);

  if (prompt.includes("__SIMULATE_URGENT__")) {
    return {
      text: `发现 P0 阻断项！\n\n\`\`\`company-actions\n${JSON.stringify({
        actions: [{ type: "escalate_urgent", title: "P0 核心回归阻断", summary: "主干端到端校验失败，需立即排查" }],
      })}\n\`\`\``,
      sessionId: resolvedSessionId,
      inputTokens: 120,
      outputTokens: 60,
      durationMs: Date.now() - start,
    };
  }

  if (role.id === "ceo" && prompt.includes("__CEO_CREATE_ROLE__")) {
    return {
      text: `我已直接新增状态追踪专员岗位并报备老板。\n\n\`\`\`company-actions\n${JSON.stringify({
        actions: [
          {
            type: "create_role",
            role: {
              id: "status-tracker",
              name: "状态进度追踪员",
              title: "需求与任务状态 0-Token 变更监测",
              tier: 3,
              reportsTo: "ops-lead",
              runtime: "mock",
              model: "mock-fast",
              agentsMd: "监测项目状态变化，无变化不唤醒。",
            },
          },
        ],
      })}\n\`\`\``,
      sessionId: resolvedSessionId,
      inputTokens: 150,
      outputTokens: 90,
      durationMs: Date.now() - start,
    };
  }

  if (role.id === "ceo" && prompt.includes("[BARRIER_AGGREGATION_CALLBACK]")) {
    const hasFailure = prompt.includes("触发原因：any_failed") || prompt.includes("触发原因：settled_with_failures");
    return {
      text: hasFailure
        ? "【CEO 批次异常汇总】并行派单批次检测到下属任务失败，已聚合各部门结构化结果并主动汇报老板。"
        : "【CEO 多部门批次汇总】并行派单批次已全部完成，已聚合各部门结构化结果并主动汇报老板。",
      sessionId: resolvedSessionId,
      inputTokens: 210,
      outputTokens: 85,
      durationMs: Date.now() - start,
    };
  }

  if (role.id === "ceo" && prompt.includes("[SUBORDINATE_REPORTS]")) {
    return {
      text: "【CEO 综合汇报】已统筹相关总监完成核查，详见执行结论。",
      sessionId: resolvedSessionId,
      inputTokens: 200,
      outputTokens: 80,
      durationMs: Date.now() - start,
    };
  }

  if (role.id === "ceo" && prompt.includes("[CEO_DAILY_BRIEFING]")) {
    return {
      text: "【CEO 每日简报】已过滤汇总今日下属自动巡检记录：常规项已归档，无阻断性异常。",
      sessionId: resolvedSessionId,
      inputTokens: 180,
      outputTokens: 70,
      durationMs: Date.now() - start,
    };
  }

  if (role.id === "ceo" && prompt.includes("[CEO_URGENT_TRIAGE]")) {
    return {
      text: "🚨【CEO 紧急上报】下属巡检触发 P0 紧急风险，请老板关注并决定是否立刻介入。",
      sessionId: resolvedSessionId,
      inputTokens: 160,
      outputTokens: 65,
      durationMs: Date.now() - start,
    };
  }

  if (prompt.includes("[SUBORDINATE_SELF_HEAL]")) {
    if (role.agentsMd?.includes("__HEAL_FAIL__")) {
      onEvent({ type: "status", summary: "自愈尝试失败（故障注入）..." });
      await sleep(20);
      throw new Error("Manager self-heal failed");
    }
    if (role.agentsMd?.includes("__HEAL_ESCALATE__")) {
      return {
        text: `直属上级无法本地修复，逐级升级上报 CEO。\n\n\`\`\`company-actions\n${JSON.stringify({
          actions: [
            {
              type: "escalate_urgent",
              title: "下属自愈无法闭环，需 CEO 协调升级",
              summary: `${role.id} 已核查下属异常，需要 CEO 介入授权模型切换或排查上游。`,
            },
          ],
        })}\n\`\`\``,
        sessionId: resolvedSessionId,
        inputTokens: 130,
        outputTokens: 60,
        durationMs: Date.now() - start,
      };
    }
    return {
      text: `[${role.name}] 已完成下属异常排查与自愈处理（未打扰 CEO）。`,
      sessionId: resolvedSessionId,
      inputTokens: 120,
      outputTokens: 50,
      durationMs: Date.now() - start,
    };
  }

  let noteCount = 0;
  try {
    const notesDir = path.join(cwd || ".", "daily-notes");
    if (fs.existsSync(notesDir)) noteCount = fs.readdirSync(notesDir).filter((f) => f.endsWith(".md")).length;
  } catch {}
  return {
    text: `[${role.name}][sess=${resolvedSessionId}][cwd=${cwd || "default"}] 已完成核查（${noteCount} 篇 daily-notes）。`,
    sessionId: resolvedSessionId,
    inputTokens: 120,
    outputTokens: 50,
    durationMs: Date.now() - start,
  };
}
