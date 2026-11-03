#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.argv.includes("--version")) { console.log("codex-cli 0.166.0"); process.exit(0); }
const threads = new Map(); let sequence = 0;
const write = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const notify = (method, params) => write({ method, params });
const log = value => { if (process.env.CODEX_FIXTURE_LOG) appendFileSync(process.env.CODEX_FIXTURE_LOG, JSON.stringify(value) + "\n"); };
createInterface({ input: process.stdin }).on("line", line => {
	const m = JSON.parse(line); log(m);
	const reply = result => write({ id: m.id, result });
	const p = m.params ?? {};
	switch (m.method) {
		case "initialize": reply({}); break;
		case "config/read": reply({ layers: [{ config: { mcp_servers: { unrelated: { command: "never-run" } } } }] }); break;
		case "account/read": reply({ account: process.env.CODEX_FIXTURE_AUTH === "signed-out" ? null : { type: process.env.CODEX_FIXTURE_AUTH ?? "chatgpt" } }); break;
		case "model/list": reply({ data: [{ id: "fixture-picker", model: "fixture-model", displayName: "Fixture model", hidden: false, inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }], nextCursor: null }); break;
		case "thread/start": {
			const id = `thread-${++sequence}`; threads.set(id, { items: [], config: p, turnId: `turn-${sequence}` }); reply({ thread: { id } }); break;
		}
		case "thread/inject_items":
			if (p.items.some(item => !item.type)) write({ id: m.id, error: { code: -32600, message: "Canonical item type required" } });
			else { threads.get(p.threadId).items = p.items; reply({}); }
			break;
		case "turn/start": {
			const thread = threads.get(p.threadId); const turnId = thread.turnId;
			const event = (method, params = {}) => notify(method, { threadId: p.threadId, turnId, ...params });
			const text = JSON.stringify(thread.items);
			const replayEvents = text.includes("fixture:replay-events");
			if (replayEvents) {
				notify("rawResponseItem/completed", { threadId: p.threadId, turnId: "historical-turn", item: { type: "reasoning", id: "rs_historical", summary: [], encrypted_content: "historical-only" } });
				for (const item of thread.items.filter(item => item.type === "reasoning")) event("rawResponseItem/completed", { item });
				event("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 12, reasoningOutputTokens: 5, totalTokens: 132 }, modelContextWindow: 256000 } });
				event("rawResponseItem/completed", { item: { type: "reasoning", id: "rs_early_current", summary: [], encrypted_content: "new-current-reasoning" } });
			}
			reply({ turn: { id: turnId, status: "inProgress" } });
			if (text.includes("fixture:malformed")) { process.stdout.write("not json\n"); break; }
			const emit = () => {
				if (thread.stopped) return;
				if (text.includes("fixture:error-context")) {
					const error = { message: "Your input exceeds the context window of this model.", codexErrorInfo: "badRequest", additionalDetails: "Bearer private-fixture-token /home/private/secret.json" };
					event("error", { error, willRetry: false });
					event("turn/completed", { turn: { id: turnId, status: "failed", error } }); return;
				}
				if (text.includes("fixture:failed-turn-only")) {
					event("turn/completed", { turn: { id: turnId, status: "failed", error: { codexErrorInfo: "usageLimitExceeded", message: "private upstream diagnostics" } } }); return;
				}
				if (text.includes("fixture:retry-then-success")) event("error", { error: { codexErrorInfo: "serverOverloaded" }, willRetry: true });
				if (text.includes("fixture:reasoning")) event("rawResponseItem/completed", { item: { type: "reasoning", id: "rs_fixture", summary: [], encrypted_content: "fixture-encrypted-reasoning" } });
				if (!replayEvents) event("thread/tokenUsage/updated", { tokenUsage: { total: { inputTokens: 120, cachedInputTokens: 40, outputTokens: 12, reasoningOutputTokens: 5, totalTokens: 132 }, modelContextWindow: 256000 } });
				if (text.includes("fixture:tool") && !thread.items.some(item => item.type === "function_call_output")) {
					const tool = thread.config.dynamicTools?.[0]?.tools?.some(tool => tool.name === "ask_user_question") ? "ask_user_question" : "ask";
					event("item/started", { item: { type: "dynamicToolCall", id: "call-fixture", tool, arguments: { question: "What is 2 + 2?" } } });
					write({ id: 10000 + sequence, method: "item/tool/call", params: { threadId: p.threadId, turnId, callId: "call-fixture", namespace: "learnharness", tool, arguments: { question: "What is 2 + 2?" } } });
				} else if (text.includes("fixture:unsupported")) {
					write({ id: 20000 + sequence, method: "item/tool/call", params: { threadId: p.threadId, turnId, callId: "bad-call", namespace: "other", tool: "ask", arguments: {} } });
				} else {
					event("item/agentMessage/delta", { itemId: "msg-fixture", delta: "Fixture " });
					event("item/agentMessage/delta", { itemId: "msg-fixture", delta: "answer." });
					event("item/completed", { item: { type: "agentMessage", id: "msg-fixture", text: "Fixture answer." } });
					event("turn/completed", { turn: { id: turnId, status: "completed" } });
				}
			};
			setTimeout(emit, text.includes("fixture:slow") ? 150 : 0); break;
		}
		case "turn/interrupt": {
			const thread = threads.get(p.threadId); if (thread) thread.stopped = true;
			reply({}); notify("turn/completed", { threadId: p.threadId, turn: { id: p.turnId, status: "interrupted" } }); break;
		}
		case "thread/unsubscribe": threads.delete(p.threadId); reply({}); break;
		case "initialized": break;
		default: if (m.method) reply({});
	}
});
