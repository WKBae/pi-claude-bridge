// Model selection + display-order policy for the model picker. The picker is
// driven by pi-ai's anthropic catalog: models appear (and disappear) with it.
// The one exception is GATED_MODELS, for access-gated ids pi-ai leaves out.
// Extracted from index.ts so tests can import without activating the extension.

const TWO_HUNDRED_K_CONTEXT = 200_000;
const ONE_M_CONTEXT = 1_000_000;

// pi-ai ships dated snapshot ids (claude-opus-4-5-20251101, ...) alongside the
// bare ids. They are never exposed.
function isDatedAlias(id: string): boolean {
	return /-20\d{6}$/.test(id);
}

// Family tiers for display order: flagship families first; unknown families
// sink below all known ones. Mythos goes last because most accounts can't use
// it, and pi falls back to a provider's first model when it has no default.
const FAMILY_ORDER = ["fable", "opus", "sonnet", "haiku", "mythos"];

// Access-gated models pi-ai's catalog leaves out. Anthropic serves Claude Mythos
// only to approved programs, so pi-ai doesn't list it and the picker would never
// show it. Each one is cloned from the Fable release it shipped beside, which
// shares its context window, max output, thinking levels and input types
// (measured, diag/CONTEXT-SIZE.md). Requests fail on accounts without access.
// If pi-ai ever lists one, its own entry wins.
const GATED_MODELS: Record<string, { from: string; name: string }> = {
	"claude-mythos-5-2": { from: "claude-fable-5-2", name: "Claude Mythos 5.2" },
	"claude-mythos-5-1": { from: "claude-fable-5-1", name: "Claude Mythos 5.1" },
};

function withGatedModels<T extends { id: string; [key: string]: any }>(piAiModels: T[]): T[] {
	const listed = new Set(piAiModels.map((m) => m.id));
	const added: T[] = [];
	for (const [id, { from, name }] of Object.entries(GATED_MODELS)) {
		const sibling = piAiModels.find((m) => m.id === from);
		if (listed.has(id) || !sibling) continue;
		added.push({ ...sibling, id, name });
	}
	return [...piAiModels, ...added];
}

// Version rank of a claude id, e.g. claude-opus-4-7 → ["opus", 4, 7], for the display sort.
function versionRank(id: string): { family: string; tuple: [number, number] } {
	const [, family, major, minor] = id.split("-");
	return { family, tuple: [Number(major) || 0, Number(minor) || 0] };
}

// Project the catalog to registerProvider metadata, newest generation first.
// updateUsage uses these public API rates for reference cost estimates, not
// Claude Code subscription charges. promptCache is omitted to disable Pi's
// replay-based cache warming; bridge refresh support has not been validated.
// See tests/unit-model-provider-contracts.mjs for the installed Pi replay contract.
// Display labels are applied after plan/long-context config is known.
export function buildModels<T extends { id: string; [key: string]: any }>(piAiModels: T[]) {
	return withGatedModels(piAiModels)
		.filter((m) => typeof m.id === "string" && !isDatedAlias(m.id))
		.sort((a, b) => {
			const fa = FAMILY_ORDER.indexOf(versionRank(a.id).family);
			const fb = FAMILY_ORDER.indexOf(versionRank(b.id).family);
			const ta = fa === -1 ? FAMILY_ORDER.length : fa;
			const tb = fb === -1 ? FAMILY_ORDER.length : fb;
			if (ta !== tb) return ta - tb;
			const ra = versionRank(a.id).tuple;
			const rb = versionRank(b.id).tuple;
			if (ra[0] !== rb[0]) return rb[0] - ra[0];
			if (ra[1] !== rb[1]) return rb[1] - ra[1];
			return a.id.localeCompare(b.id);
		})
		// Forward pricing (including tiers) and per-model thinking metadata.
		.map(({ id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap, cost }) => ({
			id,
			name,
			reasoning, input, contextWindow, maxTokens,
			thinkingLevelMap,
			cost,
		}));
}

export type LongContextSettings = {
	plan: "pro" | "max";
	longContextExtraUsage: boolean;
	// Model ids whose declared 1M context Claude Code turned out not to serve;
	// forces bare id at 200K without a code change.
	forceTwoHundredK?: string[];
};

type ClaudeCodeRuntimeModel = {
	cliModelId: string;
	contextWindow: number;
};

// The registered contextWindow must match the window the bridge requests, or
// pi's status bar and compaction threshold misreport. A catalog model declared
// at 1M is requested as `[1m]` and registered at 1M; everything else is
// requested bare and registered at 200K. The suffix is redundant for models
// Claude Code serves at 1M natively, and covers bare ids it serves at 200K
// (see diag/CONTEXT-SIZE.md).
//
// Exceptions: models the catalog declares at 1M that Claude Code serves at 1M
// only under these settings. An unentitled `[1m]` id fails every turn (400/429).
// https://code.claude.com/docs/en/model-config#extended-context
const ONE_M_EXCEPTIONS: Record<string, (settings: LongContextSettings) => boolean> = {
	"claude-opus-4-6": (settings) => settings.plan === "max" || settings.longContextExtraUsage,
	"claude-sonnet-4-6": (settings) => settings.longContextExtraUsage,
};

export function resolveClaudeCodeRuntimeModel(
	model: { id: string; contextWindow?: number | null },
	settings: LongContextSettings,
): ClaudeCodeRuntimeModel {
	const useOneM = (model.contextWindow ?? 0) >= ONE_M_CONTEXT
		&& !settings.forceTwoHundredK?.includes(model.id)
		&& (ONE_M_EXCEPTIONS[model.id]?.(settings) ?? true);
	return useOneM
		? { cliModelId: `${model.id}[1m]`, contextWindow: ONE_M_CONTEXT }
		: { cliModelId: model.id, contextWindow: TWO_HUNDRED_K_CONTEXT };
}

export function claudeCodeModelId(model: { id: string; contextWindow?: number | null }, settings: LongContextSettings): string {
	return resolveClaudeCodeRuntimeModel(model, settings).cliModelId;
}

/** The model runs at 1M only because the user chose to pay for it through Extra
 *  Usage, so its requests bill there with the plan limit not reached. */
export function extraUsageByChoice(model: { id: string }, settings: LongContextSettings): boolean {
	const planGate = ONE_M_EXCEPTIONS[model.id];
	return !!planGate && settings.longContextExtraUsage && !settings.forceTwoHundredK?.includes(model.id)
		&& !planGate({ ...settings, longContextExtraUsage: false });
}

// Produce the model metadata registered with pi. The registered contextWindow must
// match the window the bridge actually requests from Claude Code, or pi's status
// bar and auto-compaction threshold will misreport.
export function applyLongContext<T extends { id: string; name: string; contextWindow?: number | null }>(
	models: T[],
	settings: LongContextSettings,
): T[] {
	return models.map((m) => {
		const { contextWindow } = resolveClaudeCodeRuntimeModel(m, settings);
		const name = contextWindow > TWO_HUNDRED_K_CONTEXT && !/\b1M\b/i.test(m.name) ? `${m.name} 1M` : m.name;
		return contextWindow === m.contextWindow && name === m.name ? m : { ...m, contextWindow, name };
	});
}
