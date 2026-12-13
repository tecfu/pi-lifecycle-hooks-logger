import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import lifecycleLog from "../src/lifecycle-hooks-log.ts";

type Handler = (event: never, ctx: never) => unknown;

const out = join(mkdtempSync(join(tmpdir(), "lhl-")), "hooks.jsonl");
const handlers = new Map<string, Handler>();
// Deliberately the shape pi really has: ExtensionAPI exposes on/registerFlag/
// getFlag/registerTool and NO `ui`. A fake that supplies `ui` here is what let
// `pi.ui.notify` reach a release - the suite could not fail for it, while every
// resumed session painted an error box.
const notices: { message: string; type?: string }[] = [];
const pi = {
	on: (name: string, handler: Handler) => handlers.set(name, handler),
	registerFlag: () => {},
	getFlag: () => out,
};
const ctx = {
	hasUI: true,
	ui: { notify: (message: string, type?: string) => notices.push({ message, type }) },
	sessionManager: { getSessionId: () => "sess-abc" },
	model: { provider: "selfhosted-asus-gx10", id: "Qwen/Qwen3.8-Flash-Next" },
};

lifecycleLog(pi as never);

const lines = () => readFileSync(out, "utf8").trimEnd().split("\n");
const fire = async (hook: string, event: Record<string, unknown>) => {
	await handlers.get(hook)?.(event as never, ctx as never);
};

describe("log writing", () => {
	test("session_start never truncates the shared file", async () => {
		writeFileSync(out, "line from another process\n");
		await fire("session_start", { reason: "startup" });
		expect(lines()[0]).toBe("line from another process");
	});

	test("session_start logs a marker with pid and reason", async () => {
		const entry = JSON.parse(lines()[1] as string);
		expect(entry.hook).toBe("session_start");
		expect(entry.context).toBe("startup");
		expect(entry.pid).toBe(process.pid);
	});

	test("session-id and model come from the handler ctx", async () => {
		await fire("agent_start", {});
		await fire("message_end", { message: { role: "assistant" } });
		for (const raw of lines().slice(2)) {
			const entry = JSON.parse(raw);
			expect(entry["session-id"]).toBe("sess-abc");
			expect(entry.model).toBe("selfhosted-asus-gx10/Qwen/Qwen3.8-Flash-Next");
		}
	});
});

describe("session_start notice", () => {
	// The branch that crashed: only new/resume/fork touch the UI, and the old
	// tests fired reason "startup", so line 107 never ran in CI.
	test.each(["new", "resume", "fork"])("reason %s tells the user where the log went", async (reason) => {
		notices.length = 0;
		await fire("session_start", { reason });
		expect(notices.length).toBe(1);
		expect(notices[0]!.message).toContain("Lifecycle hooks log started");
		expect(notices[0]!.type).toBe("info");
	});

	test("a resumed session that came from a file says so", async () => {
		notices.length = 0;
		await fire("session_start", { reason: "resume", previousSessionFile: "/tmp/prev.jsonl" });
		expect(notices[0]!.message).toContain("from /tmp/prev.jsonl");
	});

	test("other reasons stay silent, and nothing throws either way", async () => {
		notices.length = 0;
		await fire("session_start", { reason: "startup" });
		await fire("session_start", { reason: "compact" });
		expect(notices.length).toBe(0);
	});

	test("a session with no UI is not notified into a crash", async () => {
		// --print and piped rpc have no dialog surface; the log line still lands.
		notices.length = 0;
		await handlers.get("session_start")?.({ reason: "new" } as never, {
			...ctx,
			hasUI: false,
			ui: undefined,
		} as never);
		expect(notices.length).toBe(0);
		expect(lines().at(-1)).toContain('"hook":"session_start"');
	});
});
