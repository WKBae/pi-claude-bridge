import type { Skill } from "@earendil-works/pi-coding-agent";

// What pi assembled for one agent, kept so AskClaude can forward the skills visible
// to the calling agent, including skills it inherits through an embedded parent prompt.

export type PromptCaptureInput = {
	custom?: string;
	skills: Skill[];
};

type InheritedPrompt = {
	start: number;
	end: number;
	parent: PromptCapture;
};

export type PromptCapture = PromptCaptureInput & {
	assembledPrompt: string;
	/** Which bridge boundary last recorded this key (before_agent_start | agent_start | turn_start | agent_settled). */
	source?: string;
	/** Exact previously assembled prompts embedded in `custom`. */
	inherited: InheritedPrompt[];
};

/**
 * Captures keyed by the fully assembled prompt pi sends to a provider.
 *
 * A sub-agent's systemPromptOverride embeds its parent's assembled prompt
 * verbatim. Pi currently exposes that override as an ordinary custom prompt,
 * without provenance. Linking exact prior keys recovers the inheritance graph
 * without recognizing pi prose or sub-agent markers. If pi later exposes an
 * inherited-system-prompt field, it should replace this inference.
 */
export type PromptCaptureDiagnostic = {
	/** The prompt that matched nothing: the full system prompt is too big to log
	 *  inline, so a fingerprint plus the closest match's first divergent offset
	 *  are enough to recognize the pump.
	 *
	 *  Closest is by shared prefix — the case that matters here is pi itself
	 *  rebuilding the prompt outside `before_agent_start` (a changed tool list or
	 *  fresh resource discovery), which edits near the boundary, and a prefix key
	 *  gets us to within a handful of characters of where. */
	systemPrompt: string;
	matches: { key: string; firstDivergent: number; source?: string }[];
};

export class PromptCaptures {
	private readonly captures = new Map<string, PromptCapture>();
	/** Invoked with everything that would otherwise be lost when resolution throws,
	 *  so the bridge can write it to its debug log. Kept off the throw path itself:
	 *  the resolver is hot and the caller may own a faster sink than string-building.
	 *
	 *  Set by the bridge on the shared instance; tests that want the diagnostic can
	 *  pass one per instance. */
	private readonly onDiagnose: (diagnostic: PromptCaptureDiagnostic) => void;

	/** Pi rebuilds prompts when tools change, so retain only recent lookup keys.
	 *  Inheritance edges hold direct references and survive key eviction.
	 *
	 *  Set well above any plausible working set because the costs are lopsided: a
	 *  capture is tens of KB, while evicting one that is still live fails the turn.
	 *  A parent that fans out to more distinct sub-agent prompts than this before its
	 *  own next turn would be evicted despite being in use. The bound exists only to
	 *  cap an extension that rebuilds the prompt every turn, which would otherwise
	 *  grow keys without limit. */
	constructor(private readonly limit = 256, onDiagnose?: (diagnostic: PromptCaptureDiagnostic) => void) {
		this.onDiagnose = onDiagnose ?? (() => {});
	}

	record(systemPrompt: string, input: PromptCaptureInput, source?: string): void {
		const existing = this.captures.get(systemPrompt);
		const customChanged = existing?.custom !== input.custom;
		const capture = existing ?? {
			...input,
			assembledPrompt: systemPrompt,
			skills: [],
			inherited: [],
		};

		capture.custom = input.custom;
		capture.skills = [...input.skills];
		capture.source = source;
		if (!existing || customChanged) {
			capture.inherited = this.findInheritedPrompts(systemPrompt, input.custom);
		}

		// Mutate an existing node in place so descendants retain a live reference,
		// then re-insert its key so Map order tracks recency.
		this.touch(systemPrompt, capture);
	}

	/** Exact lookup only. Callers serving a query want `resolveOrDerive`. */
	resolve(systemPrompt?: string): PromptCapture | undefined {
		if (!systemPrompt) return undefined;
		const capture = this.captures.get(systemPrompt);
		if (capture) this.touch(systemPrompt, capture);
		return capture;
	}

	/** Recency is by use, not just by record. A parent agent records its prompt once
	 *  and then only ever resolves it, so counting writes alone ages it out behind the
	 *  sub-agent prompts churning past it — observed in a real 135-message session,
	 *  where the parent's own prompt was evicted and its next turn resolved to
	 *  nothing. */
	private touch(systemPrompt: string, capture: PromptCapture): void {
		this.captures.delete(systemPrompt);
		this.captures.set(systemPrompt, capture);
		// Trims here, not only in record(): reviving an evicted node re-adds a key that
		// was not in the map, so without this a run of revivals grows it without bound.
		for (const key of this.captures.keys()) {
			if (this.captures.size <= this.limit) break;
			this.captures.delete(key);
		}
	}

	/**
	 * The capture whose skills an AskClaude call forwards.
	 *
	 * An exact key is the normal case. A prompt that only *embeds* known prompts —
	 * anything that wrapped what Pi assembled after we recorded it — resolves to a
	 * transient descendant over the whole prompt that inherits each embedded
	 * capture's skills. The descendant is not retained — its key is not ours to own.
	 *
	 * Throws when a prompt can be accounted for by neither route. Returning an empty
	 * capture instead would send Claude Code none of the agent's skills and say so
	 * only in a debug line. A failed call is recoverable; one that quietly dropped
	 * the skills is not.
	 *
	 * `canResolve` answers whether this call would succeed. A route added here belongs
	 * there too, or a caller deciding how to route a prompt will disagree with the call
	 * that resolves it.
	 */
	resolveOrDerive(systemPrompt?: string): PromptCapture | undefined {
		if (!systemPrompt) return undefined;
		const exact = this.captures.get(systemPrompt);
		if (exact) {
			this.touch(systemPrompt, exact);
			return exact;
		}

		// A capture outlives its lookup key: eviction drops the key while inheritance
		// edges keep the node alive. findInheritedPrompts deliberately skips a node whose
		// key *is* the prompt, so without this an evicted exact match would derive
		// nothing and throw. Touching it puts the key back.
		const revived = this.reachableCaptures().find((node) => node.assembledPrompt === systemPrompt);
		if (revived) {
			this.touch(systemPrompt, revived);
			return revived;
		}

		// Inheritance must be tried before any tolerance/adoption route. A sub-agent
		// child that embeds its parent's prompt verbatim contains every recorded part
		// of the parent's capture, so an "adopt the capture whose recorded parts all
		// appear here" heuristic (as drafted in upstream PR #76's findPortableMatch)
		// placed above this route would match first, re-key the PARENT's capture under
		// the child's prompt, and silently drop the child's own skills. If such a route is ever added,
		// it belongs below this block.
		const embedded = this.findInheritedPrompts(systemPrompt, systemPrompt);
		if (embedded.length === 0) {
			const matches = this.closestKnown(systemPrompt);
			this.onDiagnose({ systemPrompt, matches });
			// The query is a recorded key minus its tail. That shape is the signature of
			// pi#5581: an extension-triggered idle turn (sendMessage with triggerTurn) skips
			// before_agent_start, so the prompt renders without that turn's extension
			// additions. The capture cannot serve this turn either way, so name the bug.
			const truncated = matches.find(
				(m) => m.firstDivergent === systemPrompt.length && m.key.length > systemPrompt.length,
			);
			if (truncated) {
				throw new Error(
					`prompt-capture: this ${systemPrompt.length}-char prompt is the ${truncated.key.length}-char capture recorded at `
					+ `${truncated.source ?? "an unknown boundary"} with its final ${truncated.key.length - systemPrompt.length} chars missing. `
					+ `That shape matches pi#5581: an extension-triggered idle turn (sendMessage with triggerTurn) skips before_agent_start, `
					+ `so the prompt lacks that turn's extension additions. The call fails; the next user-typed turn resolves normally. `
					+ `Workaround: when idle, send a user message instead of triggerTurn.`,
				);
			}
			throw new Error(
				`prompt-capture: no capture for this ${systemPrompt.length}-char system prompt, and it embeds none of the ${this.captures.size} known. `
				+ `Closest known match diverges at offset ${matches[0]?.firstDivergent ?? "?"} `
				+ `(${matches.length ? matches[0].key.length : 0}-char key${matches[0]?.source ? `, last recorded at ${matches[0].source}` : ""}). `
				+ `AskClaude would receive none of this agent's skills. `
				+ `When the divergence sits at a section's opening tag, the capture and this prompt disagree about that section — `
				+ `pi's mcp_servers since pi 0.99.2, or one an extension added. `
				+ `Otherwise an extension loaded after claude-bridge rewrote the system prompt from before_agent_start — `
				+ `one that wraps it is fine, one that rebuilds or strips it leaves nothing to match — `
				+ `or pi rebuilt the prompt outside before_agent_start (a late-registered tool or fresh resource discovery).`,
			);
		}

		return { assembledPrompt: systemPrompt, custom: systemPrompt, skills: [], inherited: embedded };
	}

	/** Whether `resolveOrDerive` would return a capture for this prompt instead of throwing.
	 *  Read-only: no recency update and no diagnostic, so a routing check can ask about a
	 *  prompt that was never pi's without disturbing the registry or the debug log. */
	canResolve(systemPrompt: string): boolean {
		if (this.captures.has(systemPrompt)) return true;
		if (this.reachableCaptures().some((node) => node.assembledPrompt === systemPrompt)) return true;
		return this.findInheritedPrompts(systemPrompt, systemPrompt).length > 0;
	}

	get size(): number {
		return this.captures.size;
	}

	/** Longest shared-prefix matches, best first, for the throw diagnostic. */
	private closestKnown(systemPrompt: string): { key: string; firstDivergent: number; source?: string }[] {
		let shared = 0;
		const matches: { key: string; firstDivergent: number; source?: string }[] = [];
		for (const [key, capture] of this.captures.entries()) {
			const limit = Math.min(key.length, systemPrompt.length);
			let i = 0;
			while (i < limit && key.charCodeAt(i) === systemPrompt.charCodeAt(i)) i++;
			if (i >= shared) {
				if (i > shared) {
					shared = i;
					matches.length = 0;
				}
				matches.push({ key, firstDivergent: i, source: capture.source });
			}
		}
		return matches;
	}

	private findInheritedPrompts(systemPrompt: string, custom?: string): InheritedPrompt[] {
		if (!custom) return [];

		const candidates: Array<InheritedPrompt & { length: number }> = [];
		for (const parent of this.reachableCaptures()) {
			const key = parent.assembledPrompt;
			if (key === systemPrompt || key.length === 0) continue;
			for (let start = custom.indexOf(key); start !== -1; start = custom.indexOf(key, start + key.length)) {
				candidates.push({ start, end: start + key.length, length: key.length, parent });
			}
		}

		// A grandchild contains both its parent's key and the grandparent key
		// nested inside it. Keep the longest exact non-overlapping matches.
		candidates.sort((a, b) => b.length - a.length || a.start - b.start);
		const selected: InheritedPrompt[] = [];
		for (const candidate of candidates) {
			if (selected.some((edge) => candidate.start < edge.end && candidate.end > edge.start)) continue;
			selected.push({ start: candidate.start, end: candidate.end, parent: candidate.parent });
		}
		return selected.sort((a, b) => a.start - b.start);
	}

	private reachableCaptures(): PromptCapture[] {
		const result: PromptCapture[] = [];
		const seen = new Set<PromptCapture>();
		const visit = (capture: PromptCapture): void => {
			if (seen.has(capture)) return;
			seen.add(capture);
			result.push(capture);
			for (const edge of capture.inherited) visit(edge.parent);
		};
		for (const capture of this.captures.values()) visit(capture);
		return result;
	}
}

const SHARED_CAPTURES_KEY = Symbol.for("claude-bridge:promptCaptures");

/** Isolated agents re-evaluate this module; a process-wide instance lets AskClaude
 *  resolve their captures (issue #64). The first instance's onDiagnose wins —
 *  later callers reuse the instance as-is. Never cleared at session_shutdown: identical
 *  keys carry identical recorded parts, so cross-session reuse is safe. */
export function sharedPromptCaptures(onDiagnose?: (diagnostic: PromptCaptureDiagnostic) => void): PromptCaptures {
	const globals = globalThis as Record<symbol, PromptCaptures | undefined>;
	return (globals[SHARED_CAPTURES_KEY] ??= new PromptCaptures(256, onDiagnose));
}

/** Skills visible through inherited prompts, ancestor first and once per file. */
export function collectPromptSkills(capture: PromptCapture): Skill[] {
	const result: Skill[] = [];
	const seenPaths = new Set<string>();
	const visited = new Set<PromptCapture>();
	const visiting = new Set<PromptCapture>();

	const visit = (node: PromptCapture): void => {
		if (visited.has(node)) return;
		if (visiting.has(node)) throw new Error("Cyclic prompt inheritance");
		visiting.add(node);
		for (const edge of node.inherited) visit(edge.parent);
		for (const skill of node.skills) {
			if (skill.disableModelInvocation || seenPaths.has(skill.filePath)) continue;
			seenPaths.add(skill.filePath);
			result.push(skill);
		}
		visiting.delete(node);
		visited.add(node);
	};

	visit(capture);
	return result;
}
