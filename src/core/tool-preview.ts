import { isRecord } from "./guards.ts";
import type { ToolCallRecord } from "./tools.ts";

const SENSITIVE_KEY_PARTS = [
	"apikey",
	"api_key",
	"authorization",
	"token",
	"secret",
	"password",
	"passwd",
	"credential",
	"cookie",
	"key",
];
const MAX_DEPTH = 6;
const MAX_ENTRIES = 50;
const MAX_STRING = 1000;

function isSensitiveKey(key: string): boolean {
	const lowered = key.toLowerCase();
	return SENSITIVE_KEY_PARTS.some((part) => lowered.includes(part));
}

/** Recursively redact sensitive keys and bound huge values for display. */
export function redactToolValue(value: unknown, depth = 0): unknown {
	if (depth > MAX_DEPTH) return "[truncated]";
	if (typeof value === "string") {
		return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
	}
	if (Array.isArray(value)) {
		return value.slice(0, MAX_ENTRIES).map((entry) => redactToolValue(entry, depth + 1));
	}
	if (isRecord(value)) {
		const output: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value).slice(0, MAX_ENTRIES)) {
			output[key] = isSensitiveKey(key) ? "[redacted]" : redactToolValue(entry, depth + 1);
		}
		return output;
	}
	return value;
}

function serialize(value: unknown): string {
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return "[unserializable]";
	}
}

/** Compact, redacted argument summary for transcript/header display. */
export function toolInputSummary(input: unknown, maxChars = 200): string {
	const text = serialize(redactToolValue(input));
	return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Wider, redacted argument view for logs/export. */
export function toolInputDetail(input: unknown, maxChars = 2000): string {
	const text = serialize(redactToolValue(input));
	return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

/** Bound output/error preview by lines and characters. */
export function toolOutputPreview(text: string, maxLines = 3, maxChars = 400): string {
	const limited = text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
	const lines = limited.split("\n");
	if (lines.length <= maxLines) return limited;
	return `${lines.slice(0, maxLines).join("\n")}\n…`;
}

export function toolStatus(record: ToolCallRecord): "running" | "ok" | "error" {
	if (record.endedAt === undefined) return "running";
	return record.error ? "error" : "ok";
}

export function toolDurationLabel(record: ToolCallRecord): string | null {
	if (record.endedAt === undefined) return null;
	const ms = Math.max(0, record.endedAt - record.startedAt);
	return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}
