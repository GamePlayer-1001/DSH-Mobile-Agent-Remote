import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer, get } from "node:http";
import test from "node:test";
import { createStreamLog } from "../lib/event-stream-log.js";
import { createSseBackpressureGuard } from "../lib/sse-backpressure.js";

const soft = 256 * 1024;
const hard = 1024 * 1024;
const response = (writableLength) => Object.assign(new EventEmitter(), { writableLength });

test("a UTF-8 replay and two approvals reach a healthy reader on one connection", async (t) => {
	const log = createStreamLog({ epoch: "test" });
	for (let seq = 1; seq <= 50; seq++) {
		log.line({ type: "session/event", sessionId: "test", event: { seq, type: "tool/result", data: { text: "测".repeat(2000) } } });
	}
	const approval = (approvalId) => ({ type: "mobile/frame", frame: { type: "approval/requested", approvalId } });
	const guard = createSseBackpressureGuard(res => res.destroy());
	let queued;
	const server = createServer((req, res) => {
		res.on("close", () => guard.clear(res));
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.cork();
		const { stream, frames } = log.resume("test:0", res);
		res.write(`data: ${JSON.stringify({ type: "hello", stream })}\n\n`);
		for (const frame of frames) res.write(frame);
		res.write(`data: ${JSON.stringify(approval("pending"))}\n\n`);
		res.write(log.line(approval("live")));
		queued = res.writableLength;
		guard.check(res);
		res.once("drain", () => res.end());
		res.uncork();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const request = get({ host: "127.0.0.1", port: server.address().port, agent: false, signal: AbortSignal.timeout(5000) });
	const [incoming] = await once(request, "response");
	incoming.setEncoding("utf8");
	let text = "";
	for await (const chunk of incoming) text += chunk;
	assert.ok(queued > soft && queued < hard);
	const events = text.trim().split("\n\n").map(line => JSON.parse(line.slice(6)));
	assert.equal(events.length, 53);
	assert.equal(events[0].stream.resumed, true);
	assert.deepEqual(events.slice(1, 51).map(e => e.streamSeq), Array.from({ length: 50 }, (_, i) => i + 1));
	assert.deepEqual(events.slice(-2).map(e => e.frame.approvalId), ["pending", "live"]);
});

test("more writes cannot extend a stalled stream's deadline", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const drops = [];
	const guard = createSseBackpressureGuard((res, reason) => drops.push([res, reason]));
	const slow = response(soft + 1);
	guard.check(slow);
	t.mock.timers.tick(1999);
	for (let i = 0; i < 50; i++) guard.check(slow);
	assert.equal(slow.listenerCount("drain"), 1);
	assert.equal(drops.length, 0);
	t.mock.timers.tick(1);
	assert.deepEqual(drops, [[slow, "timeout"]]);
	assert.equal(slow.listenerCount("drain"), 0);
});

test("the hard limit takes effect immediately and only for that response", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const drops = [];
	const guard = createSseBackpressureGuard((res, reason) => drops.push([res, reason]));
	const a = response(hard), b = response(soft + 1);
	guard.check(a);
	guard.check(b);
	assert.equal(drops.length, 0);
	a.writableLength++;
	guard.check(a);
	assert.deepEqual(drops, [[a, "cap"]]);
	assert.equal(a.listenerCount("drain"), 0);
	b.writableLength = soft;
	t.mock.timers.tick(2000);
	assert.equal(drops.length, 1);
	assert.equal(b.listenerCount("drain"), 0);
});

test("drain and teardown clear the right burst without a late disconnect", t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const guard = createSseBackpressureGuard(assert.fail);
	const res = response(soft);
	guard.check(res);
	assert.equal(res.listenerCount("drain"), 0);
	res.writableLength++;
	guard.check(res);
	const [previous] = res.listeners("drain");
	res.writableLength = 0;
	res.emit("drain");
	assert.equal(res.listenerCount("drain"), 0);
	res.writableLength = soft + 1;
	guard.check(res);
	res.writableLength = 0;
	previous();
	assert.equal(res.listenerCount("drain"), 1);
	res.writableLength = soft + 1;
	guard.clear(res);
	guard.clear(res);
	assert.equal(res.listenerCount("drain"), 0);
	t.mock.timers.tick(4000);
});
