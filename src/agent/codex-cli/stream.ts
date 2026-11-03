import {
	createAssistantMessageEventStream, type Api, type AssistantMessage, type Model,
	type SimpleStreamOptions, type StreamFunction, type TranscriptContext, type ToolCall,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { codexHistory } from "./transcript.ts";
import { codexRuntime, requireCodexChatGPT, type createCodexRuntime } from "./runtime.ts";
import type { RpcMessage } from "./rpc.ts";
import { codexFailureMessage } from "./errors.ts";

type Output = AssistantMessage & { cliContextWindow?: number };
type Runtime = ReturnType<typeof createCodexRuntime>;

export function createCodexStream(runtime: Runtime): StreamFunction<Api, SimpleStreamOptions> {
	return (model, context, options) => {
		const stream = createAssistantMessageEventStream();
		const output: Output = {
			role: "assistant", provider: model.provider, api: model.api, model: model.id,
			content: [], timestamp: Date.now(), stopReason: "pending",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		};
		stream.push({ type: "start", partial: output });
		void run(runtime, model, context, options, output, stream);
		return stream;
	};
}

async function run(runtime: Runtime, model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions | undefined,
	output: Output, stream: ReturnType<typeof createAssistantMessageEventStream>): Promise<void> {
	let lease: Awaited<ReturnType<Runtime["acquire"]>> | undefined;
	let threadId: string | undefined, turnId: string | undefined;
	let removeListener: (() => void) | undefined;
	let abort: (() => void) | undefined;
	let failure: Error | undefined;
	let hasTool = false;
	let completed = false;
	const blocks = new Map<string, number>();
	let timer: NodeJS.Timeout | undefined;
	try {
		options?.signal?.throwIfAborted();
		lease = await runtime.acquire();
		const { rpc, cwd, mcpConfig } = lease.connection;
		await requireCodexChatGPT(lease.connection);
		options?.signal?.throwIfAborted();
		const tools = getCurrentTools(context.messages);
		const byName = new Map(tools.map(tool => [tool.name, tool]));
		const result = await rpc.request<{ thread: { id: string } }>("thread/start", {
			model: model.id, modelProvider: "openai", allowProviderModelFallback: false,
			ephemeral: true, experimentalRawEvents: true, cwd, sandbox: "read-only", approvalPolicy: "never",
			baseInstructions: getCurrentSystemPrompt(context.messages), developerInstructions: "",
			config: { mcp_servers: mcpConfig, model_auto_compact_token_limit: 2_000_000_000 },
			dynamicTools: tools.length ? [{ type: "namespace", name: "learnharness", description: "LearnHarness learning tools", tools: tools.map(tool => ({ type: "function", name: tool.name, description: tool.description, inputSchema: tool.parameters })) }] : [],
		});
		threadId = result.thread.id;
		const currentThread = threadId;
		const history = codexHistory(model, context);
		const replayedReasoning = new Set(history.flatMap(value => {
			const item = value as { type?: string; id?: string };
			return item.type === "reasoning" && typeof item.id === "string" ? [item.id] : [];
		}));
		await rpc.request("thread/inject_items", { threadId, items: history });
		options?.signal?.throwIfAborted();
		let settle!: () => void;
		const done = new Promise<void>(resolve => { settle = resolve; });
		const interrupt = () => {
			if (turnId) void rpc.request("turn/interrupt", { threadId: currentThread, turnId }, 5000).catch(() => {}).finally(settle);
			else settle();
		};
		const fail = (message: string) => { failure ??= new Error(message); interrupt(); };
		abort = () => fail("Codex request was cancelled.");
		options?.signal?.addEventListener("abort", abort, { once: true });
		const append = (id: string, type: "text" | "thinking", delta: string) => {
			let index = blocks.get(id);
			if (index === undefined) {
				index = output.content.length; blocks.set(id, index);
				output.content.push(type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
				stream.push(type === "text" ? { type: "text_start", contentIndex: index, partial: output } : { type: "thinking_start", contentIndex: index, partial: output });
			}
			const block = output.content[index]!;
			if (block.type === "text") { block.text += delta; stream.push({ type: "text_delta", contentIndex: index, delta, partial: output }); }
			else if (block.type === "thinking") { block.thinking += delta; stream.push({ type: "thinking_delta", contentIndex: index, delta, partial: output }); }
		};
		const handleMessage = (message: RpcMessage) => {
			try {
				if (message.method === "connection/closed") { failure ??= new Error("Codex CLI stopped before completing the response."); settle(); return; }
				const p = message.params;
				if (!p || p.threadId !== currentThread) return;
				const eventTurn = typeof p.turnId === "string" ? p.turnId : (p.turn as { id?: string } | undefined)?.id;
				if (eventTurn && eventTurn !== turnId) return;
				if (message.id !== undefined) {
					if (message.method !== "item/tool/call" || p.namespace !== "learnharness" || !byName.has(String(p.tool)) || typeof p.callId !== "string"
						|| !p.arguments || typeof p.arguments !== "object" || Array.isArray(p.arguments)) {
						rpc.reject(message.id); fail("Codex requested an unsupported tool. Only LearnHarness tools may run."); return;
					}
					if (!hasTool && !failure) {
						const call: ToolCall = { type: "toolCall", id: p.callId, name: String(p.tool), namespace: "learnharness", arguments: p.arguments as ToolCall["arguments"] };
						const contentIndex = output.content.length; output.content.push(call);
						stream.push({ type: "toolcall_start", contentIndex, partial: output });
						stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: output });
						hasTool = true;
						// Never acknowledge a tool or synthesize the learner's answer.
						// Pi executes this call; the next operation replays its real result.
						interrupt();
					}
					return;
				}
				if (message.method === "item/agentMessage/delta" && !hasTool && typeof p.delta === "string") append(String(p.itemId), "text", p.delta);
				if (message.method === "item/reasoning/summaryTextDelta" && !hasTool && typeof p.delta === "string") append(`${p.itemId}:${p.summaryIndex}`, "thinking", p.delta);
				if (message.method === "item/completed" && !hasTool) {
					const item = p.item as { type?: string; id?: string; text?: string; phase?: string } | undefined;
					if (item?.type === "agentMessage" && typeof item.text === "string" && !blocks.has(String(item.id))) append(String(item.id), "text", item.text);
					if (item?.type === "agentMessage") {
						const block = output.content[blocks.get(String(item.id)) ?? -1];
						if (block?.type === "text") block.textSignature = JSON.stringify({ v: 1, id: item.id, ...(item.phase ? { phase: item.phase } : {}) });
					}
				}
				if (message.method === "rawResponseItem/completed" && !hasTool) {
					const item = p.item as { type?: string; id?: string; encrypted_content?: string } | undefined;
					if (item?.type === "reasoning" && typeof item.id === "string" && !replayedReasoning.has(item.id)
						&& typeof item.encrypted_content === "string" && item.encrypted_content) {
						const key = `${item.id}:0`;
						if (!blocks.has(key)) append(key, "thinking", "");
						const block = output.content[blocks.get(key)!];
						if (block?.type === "thinking") block.thinkingSignature = JSON.stringify(item);
					}
				}
				if (message.method === "thread/tokenUsage/updated") {
					const usage = p.tokenUsage as { total: Record<string, number>; modelContextWindow?: number };
					const u = usage.total;
					if (![u.inputTokens, u.cachedInputTokens, u.outputTokens, u.totalTokens].every(v => Number.isSafeInteger(v) && v! >= 0) || u.cachedInputTokens! > u.inputTokens!) throw new Error();
					output.usage.input = u.inputTokens! - u.cachedInputTokens!;
					output.usage.cacheRead = u.cachedInputTokens!;
					output.usage.output = u.outputTokens!;
					output.usage.totalTokens = u.totalTokens!;
					if (Number.isSafeInteger(u.reasoningOutputTokens) && u.reasoningOutputTokens! >= 0 && u.reasoningOutputTokens! <= u.outputTokens!) output.usage.reasoning = u.reasoningOutputTokens;
					if (Number.isSafeInteger(usage.modelContextWindow) && usage.modelContextWindow! > 0) output.cliContextWindow = usage.modelContextWindow;
				}
				if (message.method === "turn/completed") {
					const turn = p.turn as { status?: string; error?: unknown };
					if (turn.status === "completed") completed = true;
					else if (!hasTool) failure ??= new Error(turn.error ? codexFailureMessage(turn.error) : "Codex did not complete the response. Retry the operation.");
					settle();
				}
				if (message.method === "error" && p.willRetry !== true) fail(codexFailureMessage(p.error));
			} catch { fail("Codex returned an invalid protocol response."); }
		};
		// Replayed notifications may arrive after inject_items responds. Only
		// turn/start's result establishes the owning turn; preserve early live
		// events until that response rather than adopting a historical turn ID.
		let starting = true;
		const early: RpcMessage[] = [];
		removeListener = rpc.listen(message => {
			if (message.method === "connection/closed") { handleMessage(message); return; }
			if (message.params?.threadId !== currentThread) return;
			if (starting) {
				if (early.length >= 2048) { fail("Codex sent too many events before starting the response."); return; }
				early.push(message);
			} else handleMessage(message);
		});
		timer = setTimeout(() => fail("Codex response timed out. Retry when ready."), 10 * 60_000);
		const started = await rpc.request<{ turn: { id: string } }>("turn/start", { threadId, input: [], effort: options?.reasoning ?? "none" });
		turnId = started.turn.id;
		starting = false;
		for (const message of early) handleMessage(message);
		early.length = 0;
		if (options?.signal?.aborted) abort();
		await done;
		if (failure) throw failure;
		if (!completed && !hasTool) throw new Error("Codex returned no completed response.");
		for (const [_, contentIndex] of blocks) {
			const block = output.content[contentIndex]!;
			if (block.type === "text") stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
			else if (block.type === "thinking") stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
		}
		output.stopReason = hasTool ? "toolUse" : "stop";
		stream.push({ type: "done", reason: output.stopReason, message: output });
	} catch (error) {
		output.stopReason = options?.signal?.aborted ? "aborted" : "error";
		output.errorMessage = error instanceof Error ? error.message : "Codex CLI request failed.";
		stream.push({ type: "error", reason: output.stopReason, error: output });
	} finally {
		clearTimeout(timer); removeListener?.();
		if (abort) options?.signal?.removeEventListener("abort", abort);
		if (lease && threadId) {
			// Release only this ephemeral thread. Never logout or kill another client.
			if (turnId && !completed) await lease.connection.rpc.request("turn/interrupt", { threadId, turnId }, 5000).catch(() => {});
			await lease.connection.rpc.request("thread/unsubscribe", { threadId }, 5000).catch(() => {});
		}
		lease?.release(); stream.end();
	}
}

export const streamCodex = createCodexStream(codexRuntime);
