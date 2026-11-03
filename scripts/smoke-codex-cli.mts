/** Native protocol gate: installed CLI, synthetic auth admission, local model.
 * Real authentication gates are covered by the unit tests. No account is used. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Type } from "typebox";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createCodexRuntime } from "../src/agent/codex-cli/runtime.ts";
import { createCodexStream } from "../src/agent/codex-cli/stream.ts";
import { setCodexModels, codexModels } from "../src/agent/codex-cli/provider.ts";

const dir = await mkdtemp(join(tmpdir(), "lh-codex-native-"));
let requests = 0;
const routes: string[] = [];
const server = createServer(async (request, response) => {
	routes.push(`${request.method} ${request.url}`);
	if (!request.url?.includes("responses")) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ models: [] })); return; }
	let body = ""; for await (const chunk of request) body += chunk;
	const input = JSON.parse(body); requests++;
	assert.deepEqual(input.tools.map((tool: { name: string }) => tool.name), ["learnharness"]);
	assert(!JSON.stringify(input.input).includes("skills_instructions"));
	const item = requests === 1
		? { type: "function_call", id: "fc_native", call_id: "call_native", namespace: "learnharness", name: "ask", arguments: JSON.stringify({ question: "What is 2 + 2?" }), status: "completed" }
		: { type: "message", id: "msg_native", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Correct: 4.", annotations: [] }] };
	if (requests === 2) {
		assert(input.input.some((item: { type: string; namespace: string }) => item.type === "function_call" && item.namespace === "learnharness"));
		assert(input.input.some((item: { type: string }) => item.type === "function_call_output"));
	}
	const result = { id: `resp_${requests}`, object: "response", created_at: 1, status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 25 }, output_tokens_details: { reasoning_tokens: 2 } } };
	response.writeHead(200, { "content-type": "text/event-stream" });
	for (const event of [{ type: "response.created", response: { ...result, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress" } },
		{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: result }]) {
		response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	}
	response.end();
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
let diagnostics = "";
const native = createCodexRuntime({ launch: (binary, args, options) => {
	const child = spawn(binary, [
	...args, "-c", "model_provider=fixture",
	"-c", 'model_providers.fixture={name="fixture",base_url="http://codex-fixture.invalid/v1",wire_api="responses",requires_openai_auth=false}',
	"-c", "features.remote_models=false",
], { ...options, stdio: "pipe", env: { NODE_ENV: "test", PATH: process.env.PATH, HOME: dir, CODEX_HOME: dir,
	HTTP_PROXY: base, HTTPS_PROXY: base, ALL_PROXY: base, NO_PROXY: "localhost,127.0.0.1" } });
	child.stderr.on("data", chunk => { diagnostics = (diagnostics + String(chunk)).slice(-4000); });
	createInterface({ input: child.stdout }).on("line", line => { const value = JSON.parse(line); if (value.error) diagnostics += `\nFixture RPC error: ${JSON.stringify(value.error)}`; });
	return child;
} });
// Substitute only the fixture account and backend binding. All other RPCs,
// including history replay, dynamic tools, usage and cancellation, are native.
const runtime = { ...native, async acquire() {
	const lease = await native.acquire();
	const rpc = new Proxy(lease.connection.rpc, { get(target, key) {
		if (key === "request") return (method: string, params: Record<string, unknown>, timeout?: number) =>
			method === "account/read" ? Promise.resolve({ account: { type: "chatgpt" } })
				: target.request(method, method === "thread/start" ? { ...params, modelProvider: "fixture" } : params, timeout);
		const value = Reflect.get(target, key, target);
		return typeof value === "function" ? value.bind(target) : value;
	} });
	return { ...lease, connection: { ...lease.connection, rpc } };
} };
try {
	setCodexModels([{ id: "gpt-test", model: "gpt-test", displayName: "Native fixture", hidden: false, supportedReasoningEfforts: [{ reasoningEffort: "low" }] }]);
	const model = codexModels()[0]!;
	const stream = createCodexStream(runtime);
	const context = normalizeContext({ systemPrompt: "You teach fixture arithmetic.", tools: [{ name: "ask", description: "Ask the learner", parameters: Type.Object({ question: Type.String() }) }], messages: [{ role: "user", content: "Ask a fixture question.", timestamp: 1 }] });
	const firstStream = stream(model, context, { reasoning: "low", signal: AbortSignal.timeout(15_000) });
	for await (const _ of firstStream) { /* Wait through native cleanup. */ }
	const first = await firstStream.result();
	assert.equal(first.stopReason, "toolUse", first.errorMessage);
	assert.equal(requests, 1);
	const secondStream = stream(model, normalizeContext({ messages: [...context.messages, first, { role: "toolResult", toolCallId: "call_native", toolName: "ask", content: [{ type: "text", text: "4" }], isError: false, timestamp: 2 }] }), { reasoning: "low", signal: AbortSignal.timeout(15_000) });
	for await (const _ of secondStream) { /* Wait through native cleanup. */ }
	const second = await secondStream.result();
	assert.equal(second.stopReason, "stop", second.errorMessage);
	assert.equal(requests, 2);
	assert(second.content.some(block => block.type === "text" && block.text === "Correct: 4."));
	assert.equal(second.usage.input, 75); assert.equal(second.usage.cacheRead, 25);
	const lease = await native.acquire();
	try {
		const listed = await lease.connection.rpc.request<{ data: unknown[] }>("thread/list", { limit: 100 });
		assert.deepEqual(listed.data, [], "ephemeral LearnHarness threads must not enter Codex history");
	} finally { lease.release(); }
	assert(routes.filter(route => route.startsWith("POST http://codex-fixture.invalid/")).length === 2, "native requests must traverse the inherited proxy");
	console.log("Codex CLI native tools/replay/usage, proxy routing and ephemeral history passed (synthetic auth).");
} catch (error) {
	console.error(diagnostics, routes); throw error;
} finally {
	await runtime.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
	await rm(dir, { recursive: true, force: true });
}
