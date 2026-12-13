/**
 * Lifecycle Hooks Log Extension
 *
 * Logs every lifecycle hook found in the Prompt → Completion Lifecycle
 * section to a JSONL file. Each line is a JSON object with timestamp,
 * session-id, hook name, prompt context, model, and hook-specific data.
 *
 * Usage:
 *   --hooks-log-output <path>   Custom log file path (default: /tmp/pi-lifecycle-hooks.jsonl)
 *   PI_LIFECYCLE_HOOKS_LOG_MAX_BYTES  Rotate (rename to `<path>.1`) past this size (default: 16 MiB)
 */

import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	buildAfterProviderResponseEntry,
	buildAgentEntry,
	buildBaseEntry,
	buildBeforeAgentStartEntry,
	buildBeforeProviderHeadersEntry,
	buildBeforeProviderRequestEntry,
	buildContextEntry,
	buildMessageEntry,
	buildToolEntry,
	buildToolResultEntry,
	buildToolUpdateEntry,
	buildTurnEntry,
	extractTextContent,
	modelInfo,
} from "./lifecycle-hooks-log-helpers.ts";

const DEFAULT_OUTPUT = "/tmp/pi-lifecycle-hooks.jsonl";
const ENV_VAR = "PI_LIFECYCLE_HOOKS_LOG";
const MAX_BYTES_ENV = "PI_LIFECYCLE_HOOKS_LOG_MAX_BYTES";
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const ROTATION_CHECK_EVERY = 100;

function resolveOutputPath(pi: ExtensionAPI): string {
	const flagVal = pi.getFlag("hooks-log-output");
	if (typeof flagVal === "string" && flagVal.length > 0) return flagVal;

	const envVal = process.env[ENV_VAR];
	if (typeof envVal === "string" && envVal.length > 0) return envVal;

	return DEFAULT_OUTPUT;
}

function resolveMaxBytes(): number {
	const parsed = Number(process.env[MAX_BYTES_ENV]);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_MAX_BYTES;
}

const ensuredDirs = new Set<string>();

function ensureDir(filePath: string): void {
	const dir = dirname(filePath);
	if (ensuredDirs.has(dir)) return;
	if (dir !== "." && !existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	ensuredDirs.add(dir);
}

let writeErrorReported = false;

function reportWriteError(outputPath: string, error: unknown): void {
	if (writeErrorReported) return;
	writeErrorReported = true;
	process.stderr.write(
		`[pi-lifecycle-hooks-logger] Failed to write ${outputPath}: ${String(error)}\n`,
	);
}

function appendLine(outputPath: string, line: string): void {
	// O_NOFOLLOW: the default path is predictable and /tmp is shared — a
	// pre-planted symlink there must not redirect appends into another file.
	// Mode 0600: entries contain prompt previews, and the file is created
	// wherever appendFileSync's umask default would leave it group/world-readable.
	const flags =
		constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
	const fd = openSync(outputPath, flags, 0o600);
	try {
		writeSync(fd, line);
	} finally {
		closeSync(fd);
	}
}

let writesSinceRotationCheck = 0;

function rotateIfNeeded(outputPath: string, maxBytes: number): void {
	try {
		if (statSync(outputPath).size > maxBytes) {
			// Append opens by path on every write, so other processes pick up
			// the fresh file after a rename; a racing rename just loses.
			renameSync(outputPath, `${outputPath}.1`);
		}
	} catch {
		// Rotation is best-effort: never let it break the hook that triggered it.
	}
}

/**
 * Build and append one entry. The builder runs inside the try: entry
 * construction (JSON.stringify of tool payloads, field extraction) is where
 * hostile shapes throw, and logging must never break the lifecycle hook.
 */
function writeLog(outputPath: string, maxBytes: number, build: () => Record<string, unknown>): void {
	try {
		ensureDir(outputPath);
		if (++writesSinceRotationCheck >= ROTATION_CHECK_EVERY) {
			writesSinceRotationCheck = 0;
			rotateIfNeeded(outputPath, maxBytes);
		}
		appendLine(outputPath, `${JSON.stringify(build())}\n`);
		writeErrorReported = false;
	} catch (error) {
		ensuredDirs.delete(dirname(outputPath));
		reportWriteError(outputPath, error);
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerFlag("hooks-log-output", {
		description:
			"Path to write lifecycle hooks JSONL log (default: /tmp/pi-lifecycle-hooks.jsonl). Also configurable via PI_LIFECYCLE_HOOKS_LOG env var.",
		type: "string",
	});

	const effectiveOutput = resolveOutputPath(pi);
	const maxBytes = resolveMaxBytes();

	// Append-only, never truncated: the default path is shared by every running
	// Pi process, and a truncate from one process eats the others' lines while
	// they are mid-write. Sessions are told apart by "session-id" + "pid".
	// Size is capped by rename-rotation to `<path>.1` (PI_LIFECYCLE_HOOKS_LOG_MAX_BYTES).
	try {
		ensureDir(effectiveOutput);
		// O_CREAT mode only applies to new files: a pre-existing log created by an
		// older, umask-default build (664 on this box) stays group-readable until
		// tightened once here. Best-effort: entries may contain prompt previews.
		try { chmodSync(effectiveOutput, 0o600); } catch { /* not created yet / not ours */ }
	} catch (error) {
		reportWriteError(effectiveOutput, error);
	}

	let currentPromptText: string | undefined;
	let promptId = 0;
	// Prompt attribution is snapshotted when a turn starts. A steering or
	// follow-up prompt submitted mid-turn fires `input` immediately; without
	// the snapshot it would re-id — and re-text — the turn already running.
	let turnPromptId = 0;
	let turnPromptText: string | undefined;
	let agentActive = false;

	// sessionManager and model live on the handler's ctx, not on the ExtensionAPI
	// the factory receives — reading them off `pi` logged "unknown" forever.
	const sessionOf = (ctx?: ExtensionContext) => ctx?.sessionManager?.getSessionId() ?? "unknown";
	const promptOf = () => (agentActive ? turnPromptText : currentPromptText);
	const promptIdOf = () => (agentActive ? turnPromptId : promptId);

	pi.on("session_start", async (event, ctx) => {
		promptId = 0;
		currentPromptText = undefined;
		turnPromptId = 0;
		turnPromptText = undefined;
		agentActive = false;
		writeLog(effectiveOutput, maxBytes, () => ({
			...buildBaseEntry(sessionOf(ctx), "session_start", promptId, undefined, modelInfo(ctx), event.reason),
			pid: process.pid,
			previousSessionFile: event.previousSessionFile,
		}));

		// Notify only where a human is looking. hasUI is true in RPC mode too
		// (pi bridges extension UI into JSON-RPC), so it is not that signal;
		// mode === "tui" is. The UI lives on the handler's ctx, not on the API
		// object: ExtensionAPI has no `ui` member at all.
		if (
			ctx?.mode === "tui" &&
			(event.reason === "new" || event.reason === "resume" || event.reason === "fork")
		) {
			const prev = event.previousSessionFile ? ` from ${event.previousSessionFile}` : "";
			ctx.ui?.notify(`Lifecycle hooks log started (session start${prev})`, "info");
		}
	});

	// input: no entry — only captures prompt text for subsequent hooks.
	pi.on("input", async (event) => {
		promptId++;
		currentPromptText = event.text;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		// pi >= 1.x splits this event: user runs carry prompt/images, custom
		// runs (sendMessage with triggerTurn) carry a CustomMessage instead.
		// For custom runs use the message's own text, never the previous
		// prompt's — attributing stale text to a run that did not submit it
		// makes the log lie about who asked for what.
		const promptText =
			event.messageType === "user"
				? event.prompt
				: (extractTextContent(event.message.content) ?? "");
		const hasImages = event.messageType === "user" && !!event.images?.length;
		turnPromptId = promptId;
		turnPromptText = promptText ? promptText : undefined;
		writeLog(effectiveOutput, maxBytes, () =>
			buildBeforeAgentStartEntry(sessionOf(ctx), turnPromptId, promptText, promptText.length, hasImages, modelInfo(ctx)),
		);
	});

	pi.on("agent_start", async (event, ctx) => {
		agentActive = true;
		if (turnPromptText === undefined) {
			turnPromptId = promptId;
			turnPromptText = currentPromptText;
		}
		writeLog(effectiveOutput, maxBytes, () =>
			buildAgentEntry(sessionOf(ctx), "agent_start", turnPromptId, turnPromptText, modelInfo(ctx)),
		);
	});

	pi.on("agent_end", async (event, ctx) => {
		writeLog(effectiveOutput, maxBytes, () =>
			buildAgentEntry(sessionOf(ctx), "agent_end", promptIdOf(), promptOf(), modelInfo(ctx)),
		);
	});

	pi.on("agent_settled", async (event, ctx) => {
		writeLog(effectiveOutput, maxBytes, () =>
			buildAgentEntry(sessionOf(ctx), "agent_settled", promptIdOf(), promptOf(), modelInfo(ctx)),
		);
		agentActive = false;
		turnPromptText = undefined;
	});

	pi.on("before_provider_headers", async (event, ctx) => {
		writeLog(effectiveOutput, maxBytes, () =>
			buildBeforeProviderHeadersEntry(sessionOf(ctx), promptIdOf(), promptOf(), modelInfo(ctx)),
		);
	});

	const GENERIC_HOOKS = [
		"message_start",
		"message_update",
		"message_end",
		"turn_start",
		"turn_end",
		"context",
		"before_provider_request",
		"after_provider_response",
		"tool_execution_start",
		"tool_call",
		"tool_execution_update",
		"tool_result",
		"tool_execution_end",
	] as const;

	for (const hook of GENERIC_HOOKS) {
		const handler = async (event: { [key: string]: unknown }, ctx: ExtensionContext) => {
			writeLog(effectiveOutput, maxBytes, () => {
				const sessionId = sessionOf(ctx);
				const model = modelInfo(ctx);
				const pid = promptIdOf();
				const promptText = promptOf();
				let entry = buildBaseEntry(sessionId, hook, pid, promptText, model, hook);

				switch (hook) {
					case "message_start":
					case "message_update":
					case "message_end": {
						const msg = event.message as
							| { role?: string; customType?: string; id?: string; content?: unknown }
							| undefined;
						entry = buildMessageEntry(sessionId, hook, pid, promptText, model, msg);
						break;
					}
					case "turn_start":
						entry = buildTurnEntry(
							sessionId,
							"turn_start",
							(event.turnIndex as number) ?? 0,
							pid,
							promptText,
							model,
						);
						break;
					case "turn_end": {
						const msg = event.message as
							| { role?: string; customType?: string; id?: string; content?: unknown }
							| undefined;
						entry = buildTurnEntry(
							sessionId,
							"turn_end",
							(event.turnIndex as number) ?? 0,
							pid,
							promptText,
							model,
							msg,
							event.toolResults as { role?: string }[] | undefined,
						);
						break;
					}
					case "context":
						entry = buildContextEntry(
							sessionId,
							event.messages as { role?: string }[] | undefined,
							pid,
							promptText,
							model,
						);
						break;
					case "before_provider_request":
						entry = buildBeforeProviderRequestEntry(
							sessionId,
							event.payload as Record<string, unknown> | undefined,
							pid,
							promptText,
							model,
						);
						break;
					case "after_provider_response":
						entry = buildAfterProviderResponseEntry(
							sessionId,
							event.status as number,
							event.headers as Record<string, unknown> ?? {},
							pid,
							promptText,
							model,
						);
						break;
					case "tool_execution_start":
					case "tool_call":
						entry = buildToolEntry(
							sessionId,
							hook,
							event.toolCallId as string,
							event.toolName as string,
							undefined,
							pid,
							promptText,
							model,
							event.args as Record<string, unknown> | undefined,
							event.input as Record<string, unknown> | undefined,
						);
						break;
					case "tool_execution_update": {
						// partialResult is `any` in pi's types and tool-defined in
						// practice: undefined, circular, or bigint-bearing values
						// must degrade inside the builder, not throw out of the hook.
						entry = buildToolUpdateEntry(
							sessionId,
							event.toolCallId as string,
							event.toolName as string,
							event.partialResult,
							pid,
							promptText,
							model,
						);
						break;
					}
					case "tool_result":
						entry = buildToolResultEntry(
							sessionId,
							event.toolCallId as string,
							event.toolName as string,
							event.isError as boolean,
							event.content as { type?: string }[] | undefined,
							pid,
							promptText,
							model,
						);
						break;
					case "tool_execution_end":
						entry = buildToolEntry(
							sessionId,
							"tool_execution_end",
							event.toolCallId as string,
							event.toolName as string,
							event.isError as boolean,
							pid,
							promptText,
							model,
						);
						break;
				}

				return entry;
			});
		};

		// @ts-expect-error - the loop is restricted to known Pi hook names, but the overloads are not union-friendly.
		pi.on(hook, handler);
	}
}
