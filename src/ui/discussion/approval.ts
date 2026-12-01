import type { ShellApprovalDecision, ShellApprovalRequest } from "../../adapters/tools/shell.ts";

type Listener = () => void;

interface PendingApproval {
	request: ShellApprovalRequest;
	signal: AbortSignal;
	onAbort: () => void;
	resolve: (decision: ShellApprovalDecision) => void;
}

function cloneRequest(request: ShellApprovalRequest): ShellApprovalRequest {
	return { ...request, requester: { ...request.requester } };
}

/**
 * One-at-a-time UI broker for host-command approvals. The shell tool awaits a
 * decision; abort resolves "deny" so an interrupted turn can never spawn.
 */
export class ApprovalBroker {
	#pending: PendingApproval | null = null;
	#listeners = new Set<Listener>();

	request(request: ShellApprovalRequest, signal: AbortSignal): Promise<ShellApprovalDecision> {
		if (this.#pending || signal.aborted) return Promise.resolve("deny");
		const outcome = Promise.withResolvers<ShellApprovalDecision>();
		const pending: PendingApproval = {
			request: cloneRequest(request),
			signal,
			onAbort: () => this.resolve("deny"),
			resolve: outcome.resolve,
		};
		signal.addEventListener("abort", pending.onAbort, { once: true });
		this.#pending = pending;
		this.#notify();
		return outcome.promise;
	}

	pending(): ShellApprovalRequest | null {
		return this.#pending ? cloneRequest(this.#pending.request) : null;
	}

	resolve(decision: ShellApprovalDecision): void {
		const pending = this.#pending;
		if (!pending) return;
		this.#pending = null;
		pending.signal.removeEventListener("abort", pending.onAbort);
		pending.resolve(decision);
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
