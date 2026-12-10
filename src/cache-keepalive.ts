// Prompt-cache keep-alive scheduling. Claude Code writes every cache entry with a
// 1h TTL, and reading an entry refreshes it. An idle session whose entry expires
// pays a full cache write of its prefix on the next turn (2x the input price)
// instead of a read (0.1x); a ping shortly before expiry reads the prefix and keeps
// it alive. This module only decides when to ping; the bridge sends the ping.
//
// One scheduler per process (globalThis), so module instances that each serve
// queries cannot arm two timers for one session.

/** How long after the cache was last touched a ping is sent. */
export const KEEPALIVE_DELAY_MS = Number(process.env.CLAUDE_BRIDGE_KEEPALIVE_DELAY_MS) || 58 * 60_000;

/** How late a timer may fire and still ping. Timers do not run while the machine
 *  sleeps, and a ping after expiry pays the full write for a session nobody uses. */
const LATE_GRACE_MS = 60_000;

/** What a ping observed. `requestAt` is when the API started its response,
 *  which refreshed the cache TTL; `hit` is whether it read the whole prefix the
 *  session had cached. */
export interface PingOutcome {
	requestAt: number;
	hit: boolean;
}

/** Sends one ping. Resolves null when the ping was skipped or failed. */
export type Ping = (signal: AbortSignal, attempt: number) => Promise<PingOutcome | null>;

interface Entry {
	timer?: ReturnType<typeof setTimeout>;
	controller?: AbortController;
}

export class CacheKeepAlive {
	private entries = new Map<string, Entry>();

	constructor(private delayMs = KEEPALIVE_DELAY_MS, private now: () => number = Date.now) {}

	/** The session made a request of its own, or ended: drop its timer and abort
	 *  a ping in flight. */
	cancel(key: string): void {
		const entry = this.entries.get(key);
		if (!entry) return;
		this.entries.delete(key);
		if (entry.timer) clearTimeout(entry.timer);
		entry.controller?.abort();
	}

	/** Schedule up to `maxPings` consecutive pings for a session whose cache was
	 *  last touched at `touchedAt`. Each ping that reads the whole prefix
	 *  schedules the next one from its own request time. */
	arm(key: string, touchedAt: number, maxPings: number, ping: Ping): void {
		this.cancel(key);
		if (maxPings < 1) return;
		const entry: Entry = {};
		this.entries.set(key, entry);
		const schedule = (at: number, attempt: number) => {
			entry.timer = setTimeout(() => void fire(at, attempt), Math.max(0, at + this.delayMs - this.now()));
			entry.timer.unref?.();
		};
		const fire = async (at: number, attempt: number) => {
			entry.timer = undefined;
			if (this.entries.get(key) !== entry) return;
			if (this.now() > at + this.delayMs + LATE_GRACE_MS) {
				this.entries.delete(key);
				return;
			}
			const controller = entry.controller = new AbortController();
			let outcome: PingOutcome | null = null;
			try { outcome = await ping(controller.signal, attempt); }
			catch { outcome = null; }
			entry.controller = undefined;
			if (this.entries.get(key) !== entry) return;
			if (outcome?.hit && attempt < maxPings) schedule(outcome.requestAt, attempt + 1);
			else this.entries.delete(key);
		};
		schedule(touchedAt, 1);
	}
}

const KEEPALIVE_KEY = Symbol.for("claude-bridge:cacheKeepAlive");

export function sharedCacheKeepAlive(): CacheKeepAlive {
	const g = globalThis as Record<symbol, unknown>;
	return (g[KEEPALIVE_KEY] ??= new CacheKeepAlive()) as CacheKeepAlive;
}
