"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { CODEX_CLI_MINIMUM_VERSION, type CodexCliStatus, type UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";

export function codexStatusLabel(status: CodexCliStatus | null): string {
	switch (status?.state) {
		case "ready": return `Ready · ${status.models} models · Codex ${status.version}`;
		case "not-found": return "Codex CLI not found";
		case "update-required": return "Codex CLI update required";
		case "signed-out": return "Sign in to Codex CLI outside LearnHarness";
		case "api-key": return "Codex CLI must use a ChatGPT login";
		default: return "Codex CLI could not be checked";
	}
}

export function CodexCliConnection() {
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [busy, setBusy] = useState(false);
	const [status, setStatus] = useState<CodexCliStatus | null>(null);
	const [error, setError] = useState<string | null>(null);
	const requests = useRef(new Set<AbortController>());
	const read = useCallback(async () => {
		const controller = new AbortController(); requests.current.add(controller);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error();
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) { setEnabled(body.settings?.codexCli?.enabled === true); setLoaded(true); }
		} catch { if (!controller.signal.aborted) setError("Could not load Codex CLI settings."); }
		finally { requests.current.delete(controller); }
	}, []);
	useEffect(() => { void read(); const active = requests.current; return () => { for (const c of active) c.abort(); }; }, [read]);
	useSettingsSaved(section => { if (section === "codexCli") void read(); });
	const check = useCallback(async (signal: AbortSignal) => {
		setBusy(true); setError(null);
		try {
			const response = await fetch("/api/codex-cli", { cache: "no-store", signal, headers: { "x-learnharness-codex-cli": "1" } });
			if (!response.ok) throw new Error();
			const value = await response.json() as CodexCliStatus;
			if (!["ready", "not-found", "update-required", "signed-out", "api-key", "error"].includes(value.state) || value.minimumVersion !== CODEX_CLI_MINIMUM_VERSION || !Number.isSafeInteger(value.models)) throw new Error();
			if (!signal.aborted) { setStatus(value); notifySettingsSaved("keys"); }
		} catch { if (!signal.aborted) { setStatus(null); setError("Could not check Codex CLI. Check its installation and connection."); } }
		finally { if (!signal.aborted) setBusy(false); }
	}, []);
	useEffect(() => {
		const controller = new AbortController();
		if (enabled) void check(controller.signal);
		else { setStatus(null); setBusy(false); }
		return () => controller.abort();
	}, [enabled, check]);
	const save = async (next: boolean) => {
		const controller = new AbortController(); requests.current.add(controller);
		setSaving(true); setError(null);
		try {
			const response = await fetch("/api/settings/codexCli", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: next }), signal: controller.signal });
			if (!response.ok) throw new Error();
			if (!controller.signal.aborted) { setEnabled(next); notifySettingsSaved("codexCli"); }
		} catch { if (!controller.signal.aborted) setError("Could not save Codex CLI settings."); }
		finally { requests.current.delete(controller); if (!controller.signal.aborted) setSaving(false); }
	};
	return <div className="space-y-2" data-testid="codex-cli-connection">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Codex CLI</span>
			<Toggle label="Codex CLI" checked={enabled} disabled={!loaded || saving} onChange={next => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-red-400">{error}</p>}
		{enabled && <>
			<div className="flex flex-wrap items-center gap-3">
				<span role="status" className="text-xs text-muted-foreground">{busy ? "Checking…" : codexStatusLabel(status)}</span>
				<Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => {
					const c = new AbortController(); requests.current.add(c); void check(c.signal).finally(() => requests.current.delete(c));
				}}>Check again</Button>
			</div>
			{status?.error && <p className="text-xs text-muted-foreground">{status.error}</p>}
			<p className="text-xs leading-relaxed text-muted-foreground">Uses your existing Codex CLI ChatGPT login on this machine. No separate LearnHarness sign-in or API key. Requires Codex {CODEX_CLI_MINIMUM_VERSION}+.</p>
			<p className="text-xs leading-relaxed text-muted-foreground">Lessons and background work send learning context to OpenAI and share your Codex plan limits. Switching this off preserves your CLI login.</p>
		</>}
	</div>;
}
