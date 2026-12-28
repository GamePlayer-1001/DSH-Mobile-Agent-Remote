/** Optional live-upgrade-v1. The original Noise cipher and mux survive; candidates carry its
 * ciphertext inside a second, authenticated mux. Only ordered ciphertext is decrypted.
 * Control barriers are in the original encrypted stream, not unauthenticated socket messages.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { MuxError } from "./mux.js";
const encoder = new TextEncoder(), decoder = new TextDecoder();
export const LIVE_UPGRADE = "live-upgrade-v1";
/**
 * Time budgets. The phone gives up first on both sides of the switch (live_upgrade.dart: 8 s before it,
 * 10 s without progress / 180 s in all after it); these are the longer backstops. A slow old line is not
 * a failure while it still drains.
 *
 * Reorder buffer: frames on a fast new path wait for the tail of a slow old one. The sender's stream flow
 * control bounds that to 32 streams x 256 KiB = 8 MiB of DATA plus small control frames, so a healthy
 * session stays well inside this budget (each held frame also costs FRAME_COST, bounding tiny frames).
 */
export const LIVE_LIMITS = Object.freeze({ prepareMs: 12_000, drainMs: 200_000, reorderFrames: 65_536, reorderBytes: 16 * 1024 * 1024 });
const FRAME_COST = 64;
export function liveControl(bytes) {
  if (bytes.length > 2048) throw new MuxError("upgrade control too large");
  const v = JSON.parse(decoder.decode(bytes));
  if (v?.t !== LIVE_UPGRADE || typeof v.id !== "string" || !/^[a-f0-9]{32}$/.test(v.id)) throw new MuxError("bad upgrade control");
  return v;
}
export const encodeLiveControl = v => encoder.encode(JSON.stringify({ t: LIVE_UPGRADE, ...v }));

export class OrderedCipher {
  constructor({ send, receive, baseSend, deliver, limits = {} }) {
    Object.assign(this, { send, receive, baseSend, deliver });
    this.limits = { ...LIVE_LIMITS, ...limits };
    this.sent = 0; this.next = 0; this.baseNext = 0;
    this.carrier = null; this.pending = new Map(); this.bytes = 0;
  }
  sendPlain(frame) {
    if (this.sent >= 0xffffffff) throw new MuxError("upgrade sequence exhausted");
    const seq = this.sent++, ciphertext = this.send.encrypt(frame);
    if (this.carrier) {
      const out = new Uint8Array(4 + ciphertext.length);
      new DataView(out.buffer).setUint32(0, seq); out.set(ciphertext, 4);
      this.carrier(out);
    } else this.baseSend(ciphertext);
  }
  base(bytes) { this.accept(this.baseNext++, bytes, null); }
  envelope(bytes, source) {
    if (bytes.length < 20 || bytes.length > 65500) throw new MuxError("bad carrier frame");
    const seq = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    this.accept(seq, bytes.subarray(4), source);
  }
  accept(seq, bytes, source) {
    if (seq < this.next) return; // already authenticated and delivered, never decrypt a duplicate
    if (seq > this.next + this.limits.reorderFrames) throw new MuxError("upgrade reorder window");
    const previous = this.pending.get(seq);
    if (previous) {
      if (previous.bytes.length !== bytes.length || !timingSafeEqual(previous.bytes, bytes)) throw new MuxError("conflicting carrier sequence");
      return;
    }
    // The frame that is due next is always taken: it is what empties the buffer.
    if (seq !== this.next && this.bytes + bytes.length + this.pending.size * FRAME_COST > this.limits.reorderBytes) throw new MuxError("upgrade reorder bytes");
    this.pending.set(seq, { bytes: bytes.slice(), source }); this.bytes += bytes.length;
    while (this.pending.has(this.next)) {
      const frame = this.pending.get(this.next); this.pending.delete(this.next); this.bytes -= frame.bytes.length;
      const plain = this.receive.decrypt(frame.bytes); this.next++;
      this.deliver(plain, frame.source);
    }
  }
  clear() { this.pending.clear(); this.bytes = 0; }
}

/** Server coordinator. A prepare ticket exists only inside the original Noise session and can
 * be consumed by one candidate of the same authenticated device. One transaction per session.
 */
export class HostLiveUpgrade {
  constructor(session, limits = {}) {
    this.session = session; this.limits = { ...LIVE_LIMITS, ...limits };
    this.id = randomBytes(16).toString("hex"); this.pending = null; this.current = null; this.closed = false;
    this.wire = new OrderedCipher({ send: session.cipherOut, receive: session.cipherIn,
      baseSend: bytes => session.sendCiphertext(bytes), deliver: (plain, source) => {
        if (source !== this.current) throw new MuxError("frame arrived on the wrong carrier");
        session.receivePlain(plain);
      }, limits });
  }
  control(bytes) {
    const msg = liveControl(bytes), s = this.session;
    if (msg.op === "prepare") {
      if (this.pending) return this.reply({ op: "busy", id: msg.id });
      const p = this.pending = { id: msg.id, ticket: randomBytes(32).toString("hex"), candidate: null, switched: false, old: this.current };
      p.timer = setTimeout(() => { if (this.pending === p) this.abort(); }, this.limits.prepareMs); p.timer.unref?.();
      return this.reply({ op: "ready", id: p.id, root: this.id, ticket: p.ticket });
    }
    const p = this.pending;
    if (!p || p.id !== msg.id) return; // late cancellation/ack from an older transaction
    if (msg.op === "cancel") { if (!p.switched) this.cancel(); return; }
    if (msg.op === "switch" && p.candidate && !p.switched) {
      p.switched = true;
      clearTimeout(p.timer); // the drain has its own, much longer budget
      p.timer = setTimeout(() => { if (this.pending === p) s.kick("upgrade drain timeout", "busy"); }, this.limits.drainMs); p.timer.unref?.();
      s.beforeCarrierSwitch?.(this.current ?? s, p.candidate);
      this.reply({ op: "barrier", id: p.id }); // last host frame on the old transport
      this.current = p.candidate;
      this.wire.carrier = frame => this.current.mux.sendCarrier(frame);
      return this.reply({ op: "switched", id: p.id });
    }
    if (msg.op === "finish" && p.switched) {
      clearTimeout(p.timer); this.pending = null;
      s.retainLiveSession();
      // The client's finish was decrypted only after every old frame in both directions.
      if (p.old) { p.old.carrierFor = null; p.old.kick("transport drained", "replaced"); }
      else s.retireBase();
      return this.reply({ op: "finished", id: p.id });
    }
    throw new MuxError("unexpected upgrade control");
  }
  attach(candidate, msg) {
    const p = this.pending;
    if (this.closed || !p || p.switched || p.candidate || msg.id !== p.id || msg.root !== this.id ||
        candidate.device?.id !== this.session.device?.id || typeof msg.ticket !== "string" || !/^[a-f0-9]{64}$/.test(msg.ticket) ||
        !timingSafeEqual(Buffer.from(msg.ticket, "hex"), Buffer.from(p.ticket, "hex"))) throw new MuxError("upgrade attachment refused");
    clearTimeout(candidate.timer);
    p.candidate = candidate; p.ticket = ""; candidate.carrierFor = this;
    candidate.mux.sendSignal(encodeLiveControl({ op: "attached", id: p.id }));
  }
  data(candidate, bytes) {
    if (this.current !== candidate && this.pending?.candidate !== candidate) throw new MuxError("unbound carrier");
    this.wire.envelope(bytes, candidate);
  }
  reply(msg) { if (!this.closed) this.session.mux.sendSignal(encodeLiveControl(msg)); }
  /** Drops the candidate of an unswitched transaction. "busy" = the phone may simply try again. */
  cancel(why = "busy") {
    const p = this.pending; if (!p) return;
    clearTimeout(p.timer); this.pending = null;
    if (p.candidate) { p.candidate.carrierFor = null; p.candidate.kick("upgrade cancelled", why); }
  }
  /** The computer's own cancel: the phone must hear it, so a switch crossing it on the wire is rolled back. */
  abort() {
    const p = this.pending; if (!p || p.switched) return;
    this.cancel();
    try { this.reply({ op: "cancelled", id: p.id }); } catch { this.session.kick("upgrade control failed", "busy"); }
  }
  lost(candidate) {
    // Frames on the current carrier cannot be recovered: the phone reconnects (nothing is replayed).
    if (candidate === this.current) this.session.kick("active upgrade carrier lost", "busy");
    else if (candidate === this.pending?.candidate) this.abort();
    // Otherwise the previous carrier, drained in this direction once "switch" arrived.
  }
  close(why = "busy") {
    if (this.closed) return; this.closed = true;
    const current = this.current; this.current = null;
    this.cancel(why); this.wire.clear();
    if (current) { current.carrierFor = null; current.kick("session closed", why); }
  }
}
