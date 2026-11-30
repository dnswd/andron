import { isRecord } from "../../core/guards.ts";

/** Base error for every CDP failure surfaced to callers. */
export class CdpError extends Error {
	constructor(message: string) {
		super(message);
		this.name = new.target.name;
	}
}

export class CdpAttachError extends CdpError {}
export class CdpConnectionError extends CdpError {}
export class CdpTimeoutError extends CdpError {}
export class CdpAbortError extends CdpError {}
export class CdpClosedError extends CdpError {}

export class CdpCommandError extends CdpError {
	readonly method: string;
	readonly code: number;

	constructor(method: string, code: number, message: string) {
		super(`CDP ${method} failed (${code}): ${message}`);
		this.method = method;
		this.code = code;
	}
}

/** Minimal transport surface; tests inject a scripted implementation. */
export interface CdpTransport {
	onMessage(handler: (data: string) => void): void;
	onClose(handler: () => void): void;
	onError(handler: (error: Error) => void): void;
	send(data: string): void;
	close(): void;
}

export type CdpTransportFactory = (
	url: string,
	options?: CdpTransportConnectOptions,
) => CdpTransport | Promise<CdpTransport>;

/** Connection inputs forwarded to the WebSocket transport. */
export interface CdpTransportConnectOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	clock?: CdpClock;
}

/** Timer handle accepted by the injectable command clock. */
export type CdpTimer = NodeJS.Timeout | number;

/** Injectable timer surface so timeout behavior is deterministic in tests. */
export interface CdpClock {
	setTimeout(callback: () => void, delayMs: number): CdpTimer;
	clearTimeout(timer: CdpTimer): void;
}

const SYSTEM_CLOCK: CdpClock = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (timer) => clearTimeout(timer),
};

export interface CdpAttachOptions {
	/** Per-command response timeout. */
	commandTimeoutMs?: number;
	/** Discovery transport override; defaults to `fetch`. */
	fetchDiscovery?: (url: string, signal?: AbortSignal) => Promise<Response>;
	/** WebSocket transport override; tests inject a scripted transport. */
	transportFactory?: CdpTransportFactory;
	/** Command timer override; tests inject a manual clock. */
	clock?: CdpClock;
	/** Bound on discovery + WebSocket attach. */
	connectTimeoutMs?: number;
}

interface PendingCommand {
	method: string;
	resolve(result: unknown): void;
	reject(error: Error): void;
	timer: CdpTimer;
	signal?: AbortSignal;
	onAbort?: () => void;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new CdpAbortError("CDP operation aborted");
}

function stringField(value: unknown, field: string): string | null {
	if (!isRecord(value)) return null;
	const fieldValue = value[field];
	return typeof fieldValue === "string" ? fieldValue : null;
}

async function defaultFetchDiscovery(url: string, signal?: AbortSignal): Promise<Response> {
	return fetch(url, { signal });
}

interface BoundedSignal {
	signal: AbortSignal;
	timedOut(): boolean;
	dispose(): void;
}

function boundedSignal(
	external: AbortSignal | undefined,
	timeoutMs: number,
	clock: CdpClock,
): BoundedSignal {
	const controller = new AbortController();
	let timedOut = false;
	const onAbort = () => controller.abort();
	if (external) {
		if (external.aborted) controller.abort();
		else external.addEventListener("abort", onAbort, { once: true });
	}
	const timer = clock.setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, timeoutMs);
	return {
		signal: controller.signal,
		timedOut: () => timedOut,
		dispose() {
			clock.clearTimeout(timer);
			external?.removeEventListener("abort", onAbort);
		},
	};
}

function raceAbort<T>(operation: Promise<T>, signal: AbortSignal, makeError: () => Error): Promise<T> {
	if (signal.aborted) {
		operation.catch(() => undefined);
		return Promise.reject(makeError());
	}
	const aborted = Promise.withResolvers<never>();
	const onAbort = () => aborted.reject(makeError());
	signal.addEventListener("abort", onAbort, { once: true });
	return Promise.race([operation, aborted.promise]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** Open a Bun WebSocket and wait for the open event before sending commands. */
export async function createWebSocketTransport(
	url: string,
	options: CdpTransportConnectOptions = {},
): Promise<CdpTransport> {
	const socket = new WebSocket(url);
	const opened = Promise.withResolvers<void>();
	const clock = options.clock ?? SYSTEM_CLOCK;
	const timeoutMs = options.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
	let settled = false;
	let cleanup: (() => void) | undefined;
	const finish = (error?: Error): void => {
		if (settled) return;
		settled = true;
		cleanup?.();
		if (error) {
			socket.close();
			opened.reject(error);
			return;
		}
		opened.resolve();
	};
	const timer = clock.setTimeout(
		() => finish(new CdpTimeoutError(`CDP WebSocket open timed out after ${timeoutMs}ms`)),
		timeoutMs,
	);
	const onAbort = () => finish(new CdpAbortError("CDP WebSocket open aborted"));
	cleanup = () => {
		clock.clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });
	socket.addEventListener("open", () => finish(), { once: true });
	socket.addEventListener("error", () => finish(new CdpConnectionError("CDP WebSocket failed to open")), {
		once: true,
	});
	if (options.signal?.aborted) finish(new CdpAbortError("CDP WebSocket open aborted"));
	await opened.promise;
	return {
		onMessage(handler) {
			socket.addEventListener("message", (event) => {
				if (typeof event.data === "string") handler(event.data);
			});
		},
		onClose(handler) {
			socket.addEventListener("close", () => handler(), { once: true });
		},
		onError(handler) {
			socket.addEventListener("error", () => handler(new CdpConnectionError("CDP WebSocket error")), {
				once: true,
			});
		},
		send(data) {
			socket.send(data);
		},
		close() {
			socket.close();
		},
	};
}

/** One CDP target/session with serialized commands and per-command timeouts. */
export class CdpClient {
	#transport: CdpTransport;
	#commandTimeoutMs: number;
	#clock: CdpClock;
	#nextId = 1;
	#pending = new Map<number, PendingCommand>();
	#queue: Promise<void> = Promise.resolve();
	#closed = false;
	#targetId: string | undefined;
	#sessionId: string | undefined;

	private constructor(transport: CdpTransport, commandTimeoutMs: number, clock: CdpClock) {
		this.#transport = transport;
		this.#commandTimeoutMs = commandTimeoutMs;
		this.#clock = clock;
		transport.onMessage((data) => {
			this.#handleMessage(data);
		});
		transport.onClose(() => {
			this.#handleDisconnect(new CdpConnectionError("CDP connection closed"));
		});
		transport.onError((error) => {
			this.#handleDisconnect(new CdpConnectionError(`CDP connection error: ${error.message}`));
		});
	}

	static fromTransport(transport: CdpTransport, commandTimeoutMs: number, clock: CdpClock = SYSTEM_CLOCK): CdpClient {
		return new CdpClient(transport, commandTimeoutMs, clock);
	}

	async initialize(signal: AbortSignal | undefined): Promise<void> {
		const created = await this.send("Target.createTarget", { url: "about:blank" }, signal);
		const targetId = stringField(created, "targetId");
		if (!targetId) throw new CdpAttachError("CDP did not return a target id");
		this.#targetId = targetId;
		const attached = await this.send("Target.attachToTarget", { targetId, flatten: true }, signal);
		const sessionId = stringField(attached, "sessionId");
		if (!sessionId) throw new CdpAttachError("CDP did not return a session id");
		this.#sessionId = sessionId;
	}

	/** Run one command on the attached page session, serialized with the queue. */
	async send(method: string, params: Record<string, unknown> = {}, signal?: AbortSignal): Promise<unknown> {
		if (this.#closed) throw new CdpClosedError("CDP client is closed");
		throwIfAborted(signal);
		const previous = this.#queue;
		const release = Promise.withResolvers<void>();
		this.#queue = release.promise;
		try {
			await previous;
			if (this.#closed) throw new CdpClosedError("CDP client is closed");
			throwIfAborted(signal);
			return await this.#sendNow(method, params, signal);
		} finally {
			release.resolve();
		}
	}

	#sendNow(method: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<unknown> {
		return new Promise((resolve, reject) => {
			const id = this.#nextId++;
			const message: Record<string, unknown> = { id, method, params };
			if (this.#sessionId) message.sessionId = this.#sessionId;
			const timer = this.#clock.setTimeout(() => {
				const pending = this.#clearPending(id);
				pending?.reject(new CdpTimeoutError(`CDP ${method} timed out after ${this.#commandTimeoutMs}ms`));
			}, this.#commandTimeoutMs);
			const pending: PendingCommand = { method, resolve, reject, timer, signal };
			this.#pending.set(id, pending);
			if (signal) {
				const onAbort = () => {
					const removed = this.#clearPending(id);
					removed?.reject(new CdpAbortError("CDP command aborted"));
				};
				pending.onAbort = onAbort;
				signal.addEventListener("abort", onAbort, { once: true });
			}
			try {
				this.#transport.send(JSON.stringify(message));
			} catch (error) {
				const removed = this.#clearPending(id);
				removed?.reject(
					new CdpConnectionError(
						`CDP transport failed to send ${method}: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			}
		});
	}

	#clearPending(id: number): PendingCommand | undefined {
		const pending = this.#pending.get(id);
		if (!pending) return undefined;
		this.#pending.delete(id);
		this.#clock.clearTimeout(pending.timer);
		if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
		return pending;
	}

	#handleMessage(data: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(data);
		} catch {
			return;
		}
		if (!isRecord(parsed) || typeof parsed.id !== "number") return;
		const pending = this.#clearPending(parsed.id);
		if (!pending) return;
		if (isRecord(parsed.error)) {
			const code = typeof parsed.error.code === "number" ? parsed.error.code : 0;
			const message = typeof parsed.error.message === "string" ? parsed.error.message : "unknown error";
			pending.reject(new CdpCommandError(pending.method, code, message));
			return;
		}
		pending.resolve(parsed.result);
	}

	#handleDisconnect(error: CdpError): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#failPending(error);
	}

	#failPending(error: Error): void {
		for (const pending of this.#pending.values()) {
			this.#clock.clearTimeout(pending.timer);
			if (pending.signal && pending.onAbort) pending.signal.removeEventListener("abort", pending.onAbort);
			pending.reject(error);
		}
		this.#pending.clear();
	}

	async dispose(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		const targetId = this.#targetId;
		this.#targetId = undefined;
		if (targetId) {
			const id = this.#nextId++;
			try {
				this.#transport.send(JSON.stringify({ id, method: "Target.closeTarget", params: { targetId } }));
			} catch {
				// The target is already unreachable; closing the transport is enough.
			}
		}
		this.#failPending(new CdpClosedError("CDP client closed"));
		this.#transport.close();
	}
}

/**
 * Discover a browser's WebSocket debugger URL, open one flattened target/session,
 * and return a client ready for page commands.
 */
export async function attachCdp(
	cdpUrl: string,
	options: CdpAttachOptions = {},
	signal?: AbortSignal,
) : Promise<CdpClient> {
	throwIfAborted(signal);
	const clock = options.clock ?? SYSTEM_CLOCK;
	const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
	const base = cdpUrl.replace(/\/+$/, "");
	const discover = options.fetchDiscovery ?? defaultFetchDiscovery;
	const discoveryBound = boundedSignal(signal, connectTimeoutMs, clock);
	let response: Response;
	try {
		response = await raceAbort(
			discover(`${base}/json/version`, discoveryBound.signal),
			discoveryBound.signal,
			() =>
				discoveryBound.timedOut()
					? new CdpTimeoutError(`CDP discovery timed out after ${connectTimeoutMs}ms`)
					: new CdpAbortError("CDP discovery aborted"),
		);
	} catch (error) {
		if (discoveryBound.timedOut()) {
			throw new CdpTimeoutError(`CDP discovery timed out after ${connectTimeoutMs}ms`);
		}
		if (signal?.aborted) throw new CdpAbortError("CDP discovery aborted");
		throw new CdpAttachError(`CDP discovery failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		discoveryBound.dispose();
	}
	throwIfAborted(signal);
	if (!response.ok) throw new CdpAttachError(`CDP discovery failed with HTTP ${response.status}`);
	let version: unknown;
	try {
		version = await response.json();
	} catch {
		throw new CdpAttachError("CDP discovery returned invalid JSON");
	}
	const webSocketDebuggerUrl = stringField(version, "webSocketDebuggerUrl");
	if (!webSocketDebuggerUrl) throw new CdpAttachError("CDP discovery did not return webSocketDebuggerUrl");

	const factory = options.transportFactory ?? createWebSocketTransport;
	const transportBound = boundedSignal(signal, connectTimeoutMs, clock);
	let transport: CdpTransport;
	try {
		const factoryPromise = Promise.resolve(
			factory(webSocketDebuggerUrl, {
				signal: transportBound.signal,
				timeoutMs: connectTimeoutMs,
				clock,
			}),
		);
		factoryPromise.then(
			(late) => {
				if (transportBound.signal.aborted) late.close();
			},
			() => undefined,
		);
		transport = await raceAbort(
			factoryPromise,
			transportBound.signal,
			() =>
				transportBound.timedOut()
					? new CdpTimeoutError(`CDP WebSocket connect timed out after ${connectTimeoutMs}ms`)
					: new CdpAbortError("CDP WebSocket connect aborted"),
		);
	} catch (error) {
		if (transportBound.timedOut()) {
			throw new CdpTimeoutError(`CDP WebSocket connect timed out after ${connectTimeoutMs}ms`);
		}
		if (signal?.aborted) throw new CdpAbortError("CDP WebSocket connect aborted");
		throw new CdpAttachError(`CDP WebSocket failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		transportBound.dispose();
	}
	throwIfAborted(signal);
	const client = CdpClient.fromTransport(
		transport,
		options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
		options.clock ?? SYSTEM_CLOCK,
	);
	try {
		await client.initialize(signal);
	} catch (error) {
		await client.dispose();
		throw error;
	}
	return client;
}
