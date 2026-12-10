import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CacheKeepAlive } from "../src/cache-keepalive.js";

const DELAY = 50;
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("CacheKeepAlive", () => {
	it("pings once per delay while pings hit, up to the cap", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		const attempts = [];
		keepAlive.arm("s", Date.now(), 2, async (_signal, attempt) => {
			attempts.push(attempt);
			return { requestAt: Date.now(), hit: true };
		});
		await tick(DELAY * 4);
		assert.deepEqual(attempts, [1, 2]);
	});

	it("stops after a miss", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		const attempts = [];
		keepAlive.arm("s", Date.now(), 3, async (_signal, attempt) => {
			attempts.push(attempt);
			return { requestAt: Date.now(), hit: false };
		});
		await tick(DELAY * 4);
		assert.deepEqual(attempts, [1]);
	});

	it("cancel drops the timer and aborts a ping in flight", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		let pinged = false;
		keepAlive.arm("a", Date.now(), 1, async () => { pinged = true; return null; });
		keepAlive.cancel("a");
		let aborted = false;
		keepAlive.arm("b", Date.now(), 2, (signal) => new Promise((resolve) => {
			signal.addEventListener("abort", () => { aborted = true; resolve({ requestAt: Date.now(), hit: true }); });
		}));
		await tick(DELAY * 1.5);
		keepAlive.cancel("b");
		await tick(DELAY * 2);
		assert.equal(pinged, false);
		assert.equal(aborted, true);
	});

	it("skips a ping whose timer fired long after the cache expired", async () => {
		let clock = 0;
		const keepAlive = new CacheKeepAlive(DELAY, () => clock);
		let pinged = false;
		keepAlive.arm("s", 0, 1, async () => { pinged = true; return null; });
		clock = DELAY + 61_000;
		await tick(DELAY * 2);
		assert.equal(pinged, false);
	});

	it("does not ping when the cap is zero", async () => {
		const keepAlive = new CacheKeepAlive(DELAY);
		let pinged = false;
		keepAlive.arm("s", Date.now(), 0, async () => { pinged = true; return null; });
		await tick(DELAY * 2);
		assert.equal(pinged, false);
	});
});
