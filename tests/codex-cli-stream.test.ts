import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Type } from "typebox";
import { getSupportedThinkingLevels, type Message, type TranscriptContext } from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createCodexRuntime, codexEnvironment } from "../src/agent/codex-cli/runtime.ts";
import { createCodexStream } from "../src/agent/codex-cli/stream.ts";
import { codexHistory } from "../src/agent/codex-cli/transcript.ts";
import { setCodexModels, codexModels } from "../src/agent/codex-cli/provider.ts";
import { codexFailureMessage } from "../src/agent/codex-cli/errors.ts";

const fixture = new URL("./fixtures/codex-cli/fake-codex.mjs", import.meta.url).pathname;
setCodexModels([{ id: "picker", model: "fixture-model", displayName: "Fixture", hidden: false,
	inputModalities: ["text", "image"], supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] }]);
const model = codexModels()[0]!;
const tools = [{ name: "ask", description: "Ask the learner", parameters: Type.Object({ question: Type.String() }) }];
function context(text: string, extra: Message[] = []): TranscriptContext {
	return normalizeContext({ messages: [{ role: "system", content: "Teach fixture arithmetic.", toolsAdded: tools, timestamp: 1 }, { role: "user", content: text, timestamp: 2 }, ...extra] });
}
function setup(t: test.TestContext, auth = "chatgpt") {
	const dir = mkdtempSync(join(tmpdir(), "lh-codex-test-")), file = join(dir, "calls.jsonl");
	const runtime = createCodexRuntime({ findBinary: () => "fixture-codex", readVersion: async () => "codex-cli 0.166.0",
		launch: (_, args, options) => spawn(process.execPath, [fixture, ...args], {
			...options, stdio: "pipe", env: { ...options.env, CODEX_FIXTURE_LOG: file, CODEX_FIXTURE_AUTH: auth },
		}),
	});
	t.after(async () => { await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
	return { stream: createCodexStream(runtime), runtime,
		calls: () => readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line) as { method?: string; id?: number; params?: Record<string, unknown> }),
	};
}

test("catalog uses discovered reasoning and modalities, without invented limits", () => {
	assert.deepEqual(getSupportedThinkingLevels(model), ["low", "high"]);
	assert.deepEqual(model.input, ["text", "image"]);
	assert.equal(model.contextWindow, 0);
});

test("streams text, counts cached/reasoning tokens once, and reports the CLI context", async t => {
	const f = setup(t), events = [];
	const stream = f.stream(model, context("fixture:text"), { reasoning: "high" });
	for await (const event of stream) events.push(event);
	const result = await stream.result();
	assert.equal(result.stopReason, "stop");
	assert.equal(result.content[0]?.type, "text");
	assert.equal(result.content[0]?.type === "text" && result.content[0].text, "Fixture answer.");
	assert.equal(events.filter(e => e.type === "text_delta").length, 2);
	assert.equal(result.usage.input, 80); assert.equal(result.usage.cacheRead, 40);
	assert.equal(result.usage.output, 12); assert.equal(result.usage.reasoning, 5); assert.equal(result.usage.totalTokens, 132);
	assert.equal((result as { cliContextWindow?: number }).cliContextWindow, 256000);
	const start = f.calls().find(c => c.method === "thread/start")!.params!;
	assert.equal(start.ephemeral, true); assert.equal(start.modelProvider, "openai");
	assert.deepEqual((start.config as Record<string, unknown>).mcp_servers, { unrelated: { enabled: false } });
	assert(!f.calls().some(c => /login|logout|getAuthStatus/.test(c.method ?? "")));
});

test("question returns control without a synthetic answer; the next operation replays the real answer", async t => {
	const f = setup(t);
	const first = f.stream(model, context("fixture:tool"), {});
	const answer = await first.result();
	assert.equal(answer.stopReason, "toolUse");
	assert.equal(answer.content[0]?.type, "toolCall");
	await new Promise(resolve => setTimeout(resolve, 50));
	assert.equal(f.calls().filter(c => c.method === "turn/start").length, 1);
	assert(!f.calls().some(c => c.id === 10001 && !c.method), "never acknowledge the held request");
	const second = f.stream(model, context("fixture:tool", [answer, { role: "toolResult", toolCallId: "call-fixture", toolName: "ask", content: [{ type: "text", text: "The learner answered 4." }], isError: false, timestamp: 3 }]), {});
	const reply = await second.result();
	assert.equal(reply.stopReason, "stop");
	const history = f.calls().filter(c => c.method === "thread/inject_items").at(-1)!.params!.items as Record<string, unknown>[];
	assert(history.some(i => i.type === "function_call" && i.call_id === "call-fixture" && i.namespace === "learnharness"));
	assert(history.some(i => i.type === "function_call_output" && JSON.stringify(i).includes("learner answered 4")));
	assert(!JSON.stringify(history).includes("question posed"));
});

test("API-key and signed-out sessions never start a model turn", async t => {
	for (const mode of ["apiKey", "signed-out"]) {
		const f = setup(t, mode), result = await f.stream(model, context("fixture:text"), {}).result();
		assert.equal(result.stopReason, "error");
		assert(!f.calls().some(c => c.method === "thread/start" || c.method === "turn/start"));
	}
});

test("undeclared tool namespaces fail instead of executing", async t => {
	const f = setup(t), result = await f.stream(model, context("fixture:unsupported"), {}).result();
	assert.equal(result.stopReason, "error"); assert.match(result.errorMessage!, /unsupported tool/);
	assert(!result.content.some(c => c.type === "toolCall"));
});

test("cancelled and parallel requests have independent threads", async t => {
	const f = setup(t), controller = new AbortController();
	const slow = f.stream(model, context("fixture:slow"), { signal: controller.signal });
	const fast = f.stream(model, context("fixture:text"), {});
	assert.equal((await fast.result()).stopReason, "stop");
	controller.abort();
	assert.equal((await slow.result()).stopReason, "aborted");
	assert.equal(f.calls().filter(c => c.method === "thread/start").length, 2);
});

test("malformed protocol fails and a fresh operation reconnects", async t => {
	const f = setup(t);
	assert.equal((await f.stream(model, context("fixture:malformed"), {}).result()).stopReason, "error");
	assert.equal((await f.stream(model, context("fixture:text"), {}).result()).stopReason, "stop");
});

test("replay retains image data and separates native roles", () => {
	const history = codexHistory(model, normalizeContext({ messages: [{ role: "user", content: [{ type: "text", text: "Image question" }, { type: "image", data: "aGVsbG8=", mimeType: "image/png" }], timestamp: 1 }] }));
	assert.match(JSON.stringify(history), /data:image\/png;base64,aGVsbG8=/);
	assert.equal((history[0] as { role: string }).role, "user");
});

test("encrypted reasoning survives a native replay without being exposed as prose", async t => {
	const f = setup(t), result = await f.stream(model, context("fixture:reasoning"), {}).result();
	const thinking = result.content.find(block => block.type === "thinking");
	assert.equal(thinking?.type === "thinking" && thinking.thinking, "");
	assert.match(thinking?.type === "thinking" ? thinking.thinkingSignature ?? "" : "", /fixture-encrypted-reasoning/);
	assert(codexHistory(model, context("fixture:reasoning", [result])).some(item => (item as { type?: string }).type === "reasoning"));
});

test("replay removes duplicate reasoning IDs from older records without changing messages", async t => {
	const f = setup(t);
	const first = await f.stream(model, context("fixture:reasoning"), {}).result();
	const later = { ...structuredClone(first), timestamp: first.timestamp + 1 };
	const transcript = context("fixture:text", [first, later]);
	const before = structuredClone(transcript);
	const history = codexHistory(model, transcript) as { type: string; id?: string }[];
	assert.equal(history.filter(item => item.type === "reasoning").length, 1);
	assert.equal(history.filter(item => item.type === "message" && item.id === "msg-fixture").length, 2, "reasoning deduplication must not delete learner-facing prose");
	assert.deepEqual(transcript, before);
});

test("historical notifications cannot establish a new turn or duplicate its input reasoning", async t => {
	const f = setup(t);
	const prior = await f.stream(model, context("fixture:reasoning"), {}).result();
	const result = await f.stream(model, context("fixture:replay-events", [prior]), {}).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	const signatures = result.content.flatMap(block => block.type === "thinking" && block.thinkingSignature ? [JSON.parse(block.thinkingSignature).id] : []);
	assert.deepEqual(signatures, ["rs_early_current"], "only newly generated reasoning belongs to this assistant message");
	assert.equal(result.usage.input, 80, "current-turn usage arriving before the start response must survive");
	assert.equal(result.usage.cacheRead, 40);
});

test("native errors identify context overflow and limits without exposing diagnostic bodies", async t => {
	const f = setup(t);
	const contextError = await f.stream(model, context("fixture:error-context"), {}).result();
	assert.equal(contextError.stopReason, "error");
	assert.match(contextError.errorMessage!, /context window exceeded/);
	assert(!/private|Bearer|secret/.test(contextError.errorMessage!));
	const limit = await f.stream(model, context("fixture:failed-turn-only"), {}).result();
	assert.equal(limit.stopReason, "error");
	assert.match(limit.errorMessage!, /usage limit reached/);
	assert(!limit.errorMessage!.includes("private"));
	assert.equal((await f.stream(model, context("fixture:retry-then-success"), {}).result()).stopReason, "stop", "recoverable errors must not terminate native retries");
});

test("structured native diagnostics preserve safe classifications and HTTP status only", () => {
	for (const [info, expected] of [["contextWindowExceeded", /context window/], ["unauthorized", /authentication/], ["modelNotFound", /selected model/], ["rateLimitExceeded", /rate limit/]] as const) {
		assert.match(codexFailureMessage({ codexErrorInfo: info, message: "Bearer private-fixture-token" }), expected);
	}
	assert.match(codexFailureMessage({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } } }), /HTTP 502/);
	assert.match(codexFailureMessage({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } }, additionalDetails: '{"code":"context_length_exceeded"}' }), /context window exceeded/);
	assert(!codexFailureMessage({ message: "Bearer secret", additionalDetails: "/home/private/key.json" }).includes("secret"));
});

test("launch environment strips LearnHarness-only controls without changing CLI home", () => {
	const previous = process.env.LH_DESKTOP_API_SECRET;
	process.env.LH_DESKTOP_API_SECRET = "fixture-only";
	try { const env = codexEnvironment(); assert.equal(env.LH_DESKTOP_API_SECRET, undefined); assert.equal(env.CODEX_HOME, process.env.CODEX_HOME); assert.equal(env.HOME, process.env.HOME); }
	finally { if (previous === undefined) delete process.env.LH_DESKTOP_API_SECRET; else process.env.LH_DESKTOP_API_SECRET = previous; }
});

test("vpn-run proxy variables survive direct process launch", () => {
	const names = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];
	const previous = names.map(name => process.env[name]);
	try {
		for (const name of names) process.env[name] = name.toLowerCase() === "no_proxy" ? "localhost,127.0.0.1" : "http://127.0.0.1:2080";
		const env = codexEnvironment();
		for (const name of names) assert.equal(env[name], process.env[name]);
	} finally { names.forEach((name, i) => { if (previous[i] === undefined) delete process.env[name]; else process.env[name] = previous[i]; }); }
});
