import type { ChildProcessWithoutNullStreams } from "node:child_process";

export type RpcMessage = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown };
type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout };

/** Private stdio only. Diagnostics and raw protocol bodies never enter logs/errors. */
export class CodexRpc {
	private nextId = 0;
	private pending = new Map<number, Pending>();
	private listeners = new Set<(message: RpcMessage) => void>();
	private buffer = "";
	private closed = false;
	private resolveStopped!: () => void;
	readonly stopped = new Promise<void>(resolve => { this.resolveStopped = resolve; });
	onClose?: () => void;

	constructor(private child: ChildProcessWithoutNullStreams) {
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.read(chunk));
		// Drain diagnostics without retaining tokens, prompts, or user paths.
		child.stderr.resume();
		child.on("error", () => this.close());
		child.on("close", () => { this.close(); this.resolveStopped(); });
		child.stdin.on("error", () => this.close());
	}

	request<T = Record<string, unknown>>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
		if (this.closed) return Promise.reject(new Error("Codex CLI connection closed. Retry the operation."));
		const id = ++this.nextId;
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Codex CLI ${method} timed out.`)); }, timeoutMs);
			this.pending.set(id, { resolve: value => resolve(value as T), reject, timer });
			this.write({ id, method, params });
		});
	}
	notify(method: string): void { this.write({ method }); }
	reject(id: number | string): void { this.write({ id, error: { code: -32601, message: "Only declared LearnHarness tools are supported." } }); }
	listen(listener: (message: RpcMessage) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
	get alive(): boolean { return !this.closed; }

	close(): void {
		if (this.closed) return;
		this.closed = true;
		for (const call of this.pending.values()) { clearTimeout(call.timer); call.reject(new Error("Codex CLI connection closed. Retry the operation.")); }
		this.pending.clear();
		for (const listener of this.listeners) listener({ method: "connection/closed" });
		this.listeners.clear();
		this.child.kill();
		const kill = setTimeout(() => this.child.kill("SIGKILL"), 1000);
		kill.unref();
		this.onClose?.();
	}
	private write(value: unknown): void {
		if (!this.closed) this.child.stdin.write(`${JSON.stringify(value)}\n`, error => { if (error) this.close(); });
	}
	private read(chunk: string): void {
		this.buffer += chunk;
		if (this.buffer.length > 16 * 1024 * 1024) { this.close(); return; }
		let end: number;
		while ((end = this.buffer.indexOf("\n")) >= 0) {
			const line = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 1);
			if (!line.trim()) continue;
			let message: RpcMessage;
			try { message = JSON.parse(line) as RpcMessage; if (!message || typeof message !== "object" || Array.isArray(message)) throw new Error(); }
			catch { this.close(); return; }
			if (typeof message.id === "number" && !message.method) {
				const pending = this.pending.get(message.id);
				if (pending) {
					this.pending.delete(message.id); clearTimeout(pending.timer);
					if (message.error) pending.reject(new Error("Codex CLI rejected the request. Check its version, account access, and configuration."));
					else pending.resolve(message.result);
				}
			} else for (const listener of this.listeners) listener(message);
		}
	}
}
