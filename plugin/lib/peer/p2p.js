/**
 * The initiator's side of the P2P transport (T-43), promoted from the tests for the computer-to-computer link (T-94):
 * the executable spec of what the Dart `P2pTransport` does, and what a host computer uses to reach another one.
 * `signalPhone` is a connected T-26 signal session (connectPhone({signal:true})).
 * offer → answer + ICE over it → DataChannel "dsh" → text `hello` → fresh Noise IK over the channel → mux client.
 * `werift` is the module (a test may pass a second, independent werift instance).
 */
import { MuxSession } from "../relay/mux.js";
import { NoiseInitiator } from "../relay/noise.js";

const enc = new TextEncoder();
const dec = new TextDecoder();

export async function p2pConnect(args) {
	const pcs = [];
	try {
		return await connectInner(args, pcs);
	} catch (err) {
		for (const pc of pcs) await pc.close().catch(() => {});
		throw err;
	}
}

async function connectInner({ signalPhone, werift, device, room, pcPub, name = "P2P Phone", kind, timeoutMs = 12_000, iceServers = [] }, pcs) {
	const pc = new werift.RTCPeerConnection({ iceServers, iceUseDefaultStunServer: false });
	pcs.push(pc);
	const dc = pc.createDataChannel("dsh");
	const deadline = setTimeout(() => fail(new Error("p2p timeout")), timeoutMs);
	deadline.unref?.();
	let fail;
	const failed = new Promise((_, reject) => (fail = reject));
	failed.catch(() => {});
	let offerSent = false;
	const early = [];
	const sendCand = (c) => {
		const { candidate, sdpMid, sdpMLineIndex } = c.toJSON();
		signalPhone.signal({ k: "ice", cand: { candidate, sdpMid, sdpMLineIndex } });
	};
	pc.onIceCandidate.subscribe((c) => {
		if (!c) return;
		if (offerSent) sendCand(c);
		else early.push(c);
	});
	let answered;
	const gotAnswer = new Promise((resolve) => (answered = resolve));
	signalPhone.onSignal = async (msg) => {
		try {
			if (msg.k === "answer") {
				await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
				answered();
			} else if (msg.k === "ice" && msg.cand) {
				await gotAnswer;
				await pc.addIceCandidate(msg.cand);
			} else if (msg.k === "bye") fail(new Error("pc said bye"));
		} catch (err) {
			fail(err);
		}
	};

	const frames = [];
	let wake = null;
	dc.onMessage.subscribe((data) => {
		frames.push(data);
		wake?.();
	});
	const next = async () => {
		while (frames.length === 0) await Promise.race([new Promise((r) => (wake = r)), failed]);
		return frames.shift();
	};
	const opened = new Promise((resolve) => dc.stateChanged.subscribe((s) => s === "open" && resolve()));

	const offer = await pc.createOffer();
	await pc.setLocalDescription(offer);
	signalPhone.signal({ k: "offer", sdp: offer.sdp });
	offerSent = true;
	for (const c of early) sendCand(c);

	await Promise.race([opened, failed]);
	const hello = await next();
	if (typeof hello !== "string" || JSON.parse(hello).t !== "hello") throw new Error("no hello on the channel");

	const noise = new NoiseInitiator({ s: device, rs: pcPub, prologue: enc.encode(`DSH-RELAY/1|${room}`) });
	dc.send(Buffer.from(noise.writeMessage1(enc.encode(JSON.stringify({ v: 1, name, ...(kind ? { kind } : {}) })))));
	const reply = await next();
	const done = noise.readMessage2(new Uint8Array(reply));
	const info = JSON.parse(dec.decode(done.payload));
	const mux = new MuxSession({ role: "client", send: (frame) => dc.send(Buffer.from(done.send.encrypt(frame))) });
	// after the handshake, binary frames go to the mux
	frames.length = 0;
	const pump = () => {
		while (frames.length > 0) {
			const f = frames.shift();
			if (typeof f !== "string") mux.receive(done.recv.decrypt(new Uint8Array(f)));
		}
	};
	dc.onMessage.subscribe(pump);
	pump();
	clearTimeout(deadline);
	mux.ping().catch(() => {}); // the other computer wants one frame it can decrypt soon after the handshake (see phone.js)
	return {
		info,
		mux,
		pc,
		dc,
		request: (req) => mux.request(req),
		closed: new Promise((resolve) => dc.stateChanged.subscribe((s) => s === "closed" && resolve())),
		close: async () => {
			mux.close("done");
			await pc.close();
		},
	};
}
