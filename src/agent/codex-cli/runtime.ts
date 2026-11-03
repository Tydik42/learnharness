import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify, isDeepStrictEqual } from "node:util";
import { CODEX_CLI_MINIMUM_VERSION } from "../../core/contracts/codex-cli.ts";
import { externalCliEnv } from "../../core/auth-env.ts";
import { codexBinary } from "./binary.ts";
import { CodexRpc } from "./rpc.ts";

/** All overrides are process-local; native login storage and CODEX_HOME are retained. */
export const CODEX_CONFIG = {
	model_provider: "openai", web_search: "disabled", notify: [], developer_instructions: "",
	project_doc_max_bytes: 0,
	include_environment_context: false, include_permissions_instructions: false,
	include_collaboration_mode_instructions: false, include_apps_instructions: false,
	skills: { include_instructions: false },
	agents: { enabled: false },
	features: {
		shell_tool: false, shell_snapshot: false, apps: false, hooks: false, plugins: false,
		remote_plugin: false, multi_agent: false, multi_agent_v2: false, multi_agent_v2_dynamic_tools: false,
		memories: false, memory_tool: false,
		// Model catalogs can require Code Mode even when its feature is off.
		// Keep its native host available, but expose LH calls directly so Pi
		// still owns execution, question suspension and transcript replay.
		goals: false, code_mode: { enabled: false, direct_only_tool_namespaces: ["learnharness"] }, code_mode_host: true, view_image: false,
		image_generation: false, js_repl: false, tool_search: false, tool_suggest: false,
		context_management: false, skip_host_skill_discovery: true,
	},
	tools: { update_plan: { enabled: false }, experimental_request_user_input: { enabled: false } },
};

function toml(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(toml).join(",")}]`;
	if (value && typeof value === "object") return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}=${toml(v)}`).join(",")}}`;
	return JSON.stringify(value);
}

export function codexEnvironment(): NodeJS.ProcessEnv {
	const env = externalCliEnv();
	for (const key of Object.keys(env)) if (key.startsWith("LH_")) delete env[key];
	delete env.ELECTRON_RUN_AS_NODE;
	return env;
}

export class CodexConnectionError extends Error {
	constructor(readonly state: "not-found" | "update-required" | "signed-out" | "api-key" | "error", message: string, readonly version: string | null = null) { super(message); }
}
export interface CodexConnection { rpc: CodexRpc; cwd: string; version: string; mcpConfig: Record<string, { enabled: false }> }

export function createCodexRuntime({ findBinary = codexBinary, readVersion,
	launch = (binary, args, options) => spawn(binary, args, { ...options, stdio: "pipe", windowsHide: true }),
}: {
	findBinary?: () => string | null;
	readVersion?: (binary: string, env: NodeJS.ProcessEnv) => Promise<string>;
	launch?: (binary: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams;
} = {}) {
	let current: Promise<CodexConnection> | undefined;
	let identity: unknown;
	let idle: NodeJS.Timeout | undefined;
	let users = 0;
	const close = async () => {
		const old = current; current = undefined; clearTimeout(idle);
		await old?.then(c => { c.rpc.close(); return c.rpc.stopped; }, () => {});
	};
	const start = async (binary: string, env: NodeJS.ProcessEnv): Promise<CodexConnection> => {
		const text = readVersion ? await readVersion(binary, env) : (await promisify(execFile)(binary, ["--version"], { env, timeout: 5000, maxBuffer: 4096, windowsHide: true })).stdout;
		const version = text.trim().match(/^codex(?:-cli)?\s+(\d+\.\d+\.\d+)$/)?.[1];
		if (!version) throw new CodexConnectionError("error", "Could not check Codex CLI's version.");
		const parts = version.split(".").map(Number), floor = CODEX_CLI_MINIMUM_VERSION.split(".").map(Number);
		const difference = parts.map((n, i) => n - floor[i]!).find(n => n !== 0) ?? 0;
		if (difference < 0) throw new CodexConnectionError("update-required", `Update Codex CLI to ${CODEX_CLI_MINIMUM_VERSION} or later outside LearnHarness.`, version);
		const cwd = await mkdtemp(join(tmpdir(), "learnharness-codex-"));
		const args = ["app-server", ...Object.entries(CODEX_CONFIG).flatMap(([k, v]) => ["-c", `${k}=${toml(v)}`])];
		const rpc = new CodexRpc(launch(binary, args, { cwd, env }));
		rpc.onClose = () => { void rm(cwd, { recursive: true, force: true }); };
		try {
			await rpc.request("initialize", { clientInfo: { name: "learnharness", version: "0.4.1" }, capabilities: { experimentalApi: true } });
			rpc.notify("initialized");
			// Disable each configured MCP server explicitly: empty TOML tables can merge.
			const config = await rpc.request<{ layers?: { config?: { mcp_servers?: Record<string, unknown> } }[] }>("config/read", { includeLayers: true });
			const mcpConfig: Record<string, { enabled: false }> = {};
			const disableMcp = (value: unknown): void => {
				if (!value || typeof value !== "object" || Array.isArray(value)) return;
				for (const [name, child] of Object.entries(value)) {
					if (name === "mcp_servers" && child && typeof child === "object") for (const server of Object.keys(child)) mcpConfig[server] = { enabled: false };
					else disableMcp(child);
				}
			};
			for (const layer of config.layers ?? []) disableMcp(layer.config);
			rpc.listen(message => { if (message.id !== undefined && message.method && !message.params?.threadId) rpc.reject(message.id); });
			return { rpc, cwd, version, mcpConfig };
		} catch (error) { rpc.close(); throw error; }
	};
	return {
		async acquire(): Promise<{ connection: CodexConnection; release(): void }> {
			const binary = findBinary();
			if (!binary) throw new CodexConnectionError("not-found", "Codex CLI was not found. Install it outside LearnHarness.");
			const env = codexEnvironment();
			if (current && !isDeepStrictEqual(identity, { binary, env })) close();
			identity = { binary, env };
			clearTimeout(idle); users++;
			try {
				current ??= start(binary, env);
				let connection = await current;
				if (!connection.rpc.alive) { current = start(binary, env); connection = await current; }
				let released = false;
				return { connection, release() {
					if (released) return; released = true; users--;
					if (users === 0) { idle = setTimeout(() => { void close(); }, 30_000); idle.unref(); }
				} };
			} catch (error) { users--; close(); throw error; }
		}, close,
	};
}

export async function requireCodexChatGPT(connection: CodexConnection): Promise<void> {
	const result = await connection.rpc.request<{ account: { type: string } | null }>("account/read", { refreshToken: false });
	if (!result.account) throw new CodexConnectionError("signed-out", "Sign in with ChatGPT in Codex CLI on this machine, then check again. No LearnHarness sign-in is needed.", connection.version);
	if (result.account.type !== "chatgpt") throw new CodexConnectionError("api-key", "This provider requires Codex CLI's ChatGPT login. API-key and other billing modes are not used.", connection.version);
}

const runtimeKey = Symbol.for("lh.codexCli.runtime");
const runtimes = globalThis as Record<symbol, ReturnType<typeof createCodexRuntime> | undefined>;
export const codexRuntime = runtimes[runtimeKey] ??= createCodexRuntime();
