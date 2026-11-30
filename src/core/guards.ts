/**
 * Canonical guard for untrusted boundary data. Values narrow to a plain object;
 * callers still validate each field they consume.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
