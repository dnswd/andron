import type { AskRequest, AskResult } from "../../adapters/tools/ask.ts";

type Listener = () => void;

interface PendingAsk {
	request: AskRequest;
	signal: AbortSignal;
	onAbort: () => void;
	resolve: (result: AskResult | null) => void;
}

function cloneRequest(request: AskRequest): AskRequest {
	return { ...request, requester: { ...request.requester } };
}

/**
 * One-at-a-time UI broker for agent questions. The ask tool awaits the form;
 * an interrupted turn or a session reset resolves null so nothing hangs.
 */
export class AskBroker {
	#pending: PendingAsk | null = null;
	#listeners = new Set<Listener>();

	request(request: AskRequest, signal: AbortSignal): Promise<AskResult | null> {
		if (this.#pending || signal.aborted) return Promise.resolve(null);
		const outcome = Promise.withResolvers<AskResult | null>();
		const pending: PendingAsk = {
			request: cloneRequest(request),
			signal,
			onAbort: () => this.resolve(null),
			resolve: outcome.resolve,
		};
		signal.addEventListener("abort", pending.onAbort, { once: true });
		this.#pending = pending;
		this.#notify();
		return outcome.promise;
	}

	pending(): AskRequest | null {
		return this.#pending ? cloneRequest(this.#pending.request) : null;
	}

	resolve(result: AskResult | null): void {
		const pending = this.#pending;
		if (!pending) return;
		this.#pending = null;
		pending.signal.removeEventListener("abort", pending.onAbort);
		pending.resolve(result);
		this.#notify();
	}

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	#notify(): void {
		for (const listener of this.#listeners) listener();
	}
}
