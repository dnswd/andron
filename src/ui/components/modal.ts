import { theme } from "@oh-my-pi/pi-tui";
import { boxed } from "./chrome.ts";

/** Bordered panel width, leaving room for the modal's left inset. */
export function modalPanelWidth(width: number): number {
	return Math.min(Math.max(40, width - 2), 88);
}

export function modalInnerWidth(width: number): number {
	return modalPanelWidth(width) - 4;
}

/** Center a bordered panel in the full viewport. */
export function modalFrame(title: string, lines: readonly string[], width: number, rows: number): string[] {
	const boxWidth = modalPanelWidth(width);
	const box = boxed(theme, title, lines, boxWidth);
	const left = " ".repeat(Math.max(0, Math.floor((width - boxWidth) / 2)));
	const top = Math.max(0, Math.floor((rows - box.length) / 2));
	const out: string[] = [];
	for (let i = 0; i < top; i++) out.push("");
	for (const line of box) out.push(left + line);
	while (out.length < rows) out.push("");
	return out.slice(0, rows);
}
