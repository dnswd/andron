import { sharedSpinnerFrame, truncateToWidth, visibleWidth, type Theme } from "@oh-my-pi/pi-tui";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function spinnerGlyph(now = Date.now()): string {
	return SPINNER_FRAMES[sharedSpinnerFrame(SPINNER_FRAMES.length, now)] ?? "⠋";
}

export function padRight(text: string, width: number): string {
	const used = visibleWidth(text);
	if (used >= width) return text;
	return text + " ".repeat(width - used);
}

export function fit(text: string, width: number): string {
	return truncateToWidth(text, Math.max(0, width));
}

export function humanTokens(value: number): string {
	if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
	if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
	return String(value);
}

export function humanDuration(ms: number): string {
	const totalSeconds = Math.max(0, Math.floor(ms / 1000));
	const seconds = totalSeconds % 60;
	const minutes = Math.floor(totalSeconds / 60) % 60;
	const hours = Math.floor(totalSeconds / 3600);
	if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
	return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

export function humanCost(value: number): string {
	if (!Number.isFinite(value) || value <= 0) return "—";
	if (value < 0.01) return `$${value.toFixed(4)}`;
	return `$${value.toFixed(2)}`;
}

export function rule(theme: Theme, label: string, width: number): string {
	const lead = theme.fg("borderMuted", "──");
	const styled = `${lead} ${theme.fg("muted", label)} `;
	const used = visibleWidth(styled);
	const tail = "─".repeat(Math.max(0, width - used));
	return `${styled}${theme.fg("borderMuted", tail)}`;
}

export function ambientRule(theme: Theme, width: number): string {
	return theme.fg("borderMuted", "─".repeat(Math.max(0, width)));
}

export function keyHint(theme: Theme, key: string, label: string): string {
	return `${theme.fg("accent", key)} ${theme.fg("muted", label)}`;
}

export function hintLine(theme: Theme, pairs: ReadonlyArray<readonly [string, string]>, width: number): string {
	return fit(pairs.map(([key, label]) => keyHint(theme, key, label)).join(theme.fg("dim", " · ")), width);
}

export function selectedBand(theme: Theme, line: string, width: number, active: boolean): string {
	const padded = padRight(line, width);
	return active ? theme.bgFill("selectedBg", padded) : padded;
}

export function boxed(theme: Theme, title: string, lines: readonly string[], width: number): string[] {
	const inner = Math.max(4, width - 4);
	const out = [theme.fg("border", `┌─ ${theme.fg("accent", title)} ${"─".repeat(Math.max(0, width - visibleWidth(title) - 5))}┐`)];
	for (const line of lines) {
		const padded = padRight(fit(line, inner), inner);
		out.push(`${theme.fg("border", "│")} ${padded} ${theme.fg("border", "│")}`);
	}
	out.push(theme.fg("border", `└${"─".repeat(width - 2)}┘`));
	return out;
}
