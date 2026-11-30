import { theme, truncateToWidth } from "@oh-my-pi/pi-tui";
import type { ToolCallRecord } from "../../core/tools.ts";
import {
	toolDurationLabel,
	toolInputDetail,
	toolInputSummary,
	toolOutputPreview,
	toolStatus,
} from "../../core/tool-preview.ts";

function statusText(record: ToolCallRecord): string {
	const status = toolStatus(record);
	const color = status === "error" ? "error" : status === "ok" ? "success" : "accent";
	return theme.fg(color, status === "running" ? "running…" : status);
}

function header(record: ToolCallRecord, width: number): string {
	const duration = toolDurationLabel(record);
	const suffix = duration ? ` · ${duration}` : "";
	return truncateToWidth(
		`${theme.fg("accent", "⚙")} ${theme.fg("muted", record.name)} · ${statusText(record)}${theme.fg("dim", suffix)} ${theme.fg("dim", toolInputSummary(record.input))}`,
		width,
	);
}

/** Compact transcript block: header plus up to three output/error preview lines. */
export function transcriptToolCallLines(record: ToolCallRecord, width: number): string[] {
	const lines = [header(record, width)];
	const body = record.error ?? record.output;
	if (body) {
		for (const line of toolOutputPreview(body, 3, 400).split("\n")) {
			lines.push(truncateToWidth(theme.fg(record.error ? "error" : "dim", `  ${line}`), width));
		}
	} else if (toolStatus(record) === "running") {
		lines.push(truncateToWidth(theme.fg("dim", "  waiting for result…"), width));
	}
	return lines;
}

/** Detailed agent-log block: wider redacted args and more output. */
export function logToolCallLines(record: ToolCallRecord, width: number): string[] {
	const lines = [
		header(record, width),
		truncateToWidth(theme.fg("dim", `  args ${toolInputDetail(record.input, 1200)}`), width),
	];
	const body = record.error ?? record.output;
	if (body) {
		for (const line of toolOutputPreview(body, 8, 1000).split("\n")) {
			lines.push(truncateToWidth(theme.fg(record.error ? "error" : "dim", `  ${line}`), width));
		}
	} else if (toolStatus(record) === "running") {
		lines.push(truncateToWidth(theme.fg("dim", "  waiting for result…"), width));
	}
	return lines;
}
