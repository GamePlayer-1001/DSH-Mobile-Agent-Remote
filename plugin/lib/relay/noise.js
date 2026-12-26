/**
 * Noise_IK_25519_ChaChaPoly_SHA256（https://noiseprotocol.org/noise.html，rev 34）。
 *
 * 为什么是 IK：手机已经从配对二维码里知道电脑的静态公钥（预消息 `<- s`），第一条消息就能把自己的静态公钥
 * 加密后带过去——一个往返完成**双向认证 + 前向保密**；之后每次重连也是一个往返。
 *
 *   <- s
 *   ...
 *   -> e, es, s, ss
 *   <- e, ee, se
 *
 * 选 SHA-256（而不是 BLAKE2s）是为了让 Flutter 端除了 X25519 与 ChaCha20-Poly1305 之外只需要它已有的 `crypto` 包。
 *
 * 一致性：除往返 / 篡改 / 重放 / 身份冒充等性质测试外，发起方与响应方都对照了官方测试向量（cacophony 与 snow，
 * test/vectors/noise-official-ik.json，T-224），逐字节一致；手机端 Dart 发起方跑同一份向量。
 */
import { EMPTY, aeadDecrypt, aeadEncrypt, concat, equalBytes, hkdf, sha256, x25519Dh, x25519Generate, x25519PublicOf } from "./crypto.js";

export const PROTOCOL_NAME = "Noise_IK_25519_ChaChaPoly_SHA256";
export const MAX_MESSAGE = 65535;
const DHLEN = 32;
const TAGLEN = 16;

/** 传输阶段的单向加密状态。n 是 64 位计数器；Noise 规定 2^64-1 保留给 rekey，这里直接当上限。 */
export class CipherState {
	constructor(key) {
		this.k = key ?? null;
		this.n = 0n;
	}
	hasKey() {
		return this.k !== null;
	}
	encrypt(plaintext, ad = EMPTY) {
		if (this.k === null) return plaintext;
		if (this.n >= 0xffffffffffffffffn) throw new Error("nonce exhausted");
		const out = aeadEncrypt(this.k, this.n, ad, plaintext);
		this.n += 1n;
		return out;
	}
	decrypt(ciphertext, ad = EMPTY) {
		if (this.k === null) return ciphertext;
		if (this.n >= 0xffffffffffffffffn) throw new Error("nonce exhausted");
		const out = aeadDecrypt(this.k, this.n, ad, ciphertext); // 认证失败抛错，n 不前进
		this.n += 1n;
		return out;
	}
}

class SymmetricState {
	constructor(protocolName) {
		const name = new TextEncoder().encode(protocolName);
		if (name.length <= 32) {
			const h = new Uint8Array(32);
			h.set(name);
			this.h = h;
		} else {
			this.h = sha256(name);
		}
		this.ck = this.h;
		this.cipher = new CipherState(null);
	}
	mixHash(data) {
		this.h = sha256(this.h, data);
	}
	mixKey(ikm) {
		const [ck, tempK] = hkdf(this.ck, ikm, 2);
		this.ck = ck;
		this.cipher = new CipherState(tempK);
	}
	encryptAndHash(plaintext) {
		const ct = this.cipher.encrypt(plaintext, this.h);
		this.mixHash(ct);
		return ct;
	}
	decryptAndHash(ciphertext) {
		const pt = this.cipher.decrypt(ciphertext, this.h);
		this.mixHash(ciphertext);
		return pt;
	}
	split() {
		const [k1, k2] = hkdf(this.ck, EMPTY, 2);
		return [new CipherState(k1), new CipherState(k2)];
	}
}

const checkKeyPair = (kp, name) => {
	if (!kp || kp.priv?.length !== 32 || kp.pub?.length !== 32) throw new Error(`${name} must be an x25519 keypair`);
};

/**
 * 发起方（手机）。`rs` 是电脑的静态公钥（来自二维码）。
 * `ephemeral` 仅供测试注入固定临时密钥（生成固定向量）；生产里不要传。
 */
export class NoiseInitiator {
	constructor({ s, rs, prologue = EMPTY, ephemeral } = {}) {
		checkKeyPair(s, "s");
		if (rs?.length !== 32) throw new Error("rs must be 32 bytes");
		this.s = s;
		this.rs = rs;
		this.e = ephemeral ?? null;
		this.re = null;
		this.sym = new SymmetricState(PROTOCOL_NAME);
		this.sym.mixHash(prologue);
		this.sym.mixHash(rs); // 预消息 `<- s`
		this.state = "start";
	}
	/** -> e, es, s, ss，附带加密负载。 */
	writeMessage1(payload = EMPTY) {
		if (this.state !== "start") throw new Error("bad state");
		this.e = this.e ?? x25519Generate();
		const parts = [this.e.pub];
		this.sym.mixHash(this.e.pub);
		this.sym.mixKey(x25519Dh(this.e.priv, this.rs)); // es
		parts.push(this.sym.encryptAndHash(this.s.pub)); // s
		this.sym.mixKey(x25519Dh(this.s.priv, this.rs)); // ss
		parts.push(this.sym.encryptAndHash(payload));
		const msg = concat(...parts);
		if (msg.length > MAX_MESSAGE) throw new Error("message too large");
		this.state = "sent1";
		return msg;
	}
	/** <- e, ee, se；成功后返回 { payload, send, recv, handshakeHash }。 */
	readMessage2(msg) {
		if (this.state !== "sent1") throw new Error("bad state");
		if (msg.length < DHLEN + TAGLEN || msg.length > MAX_MESSAGE) throw new Error("bad handshake message");
		this.re = msg.subarray(0, DHLEN);
		this.sym.mixHash(this.re);
		this.sym.mixKey(x25519Dh(this.e.priv, this.re)); // ee
		this.sym.mixKey(x25519Dh(this.s.priv, this.re)); // se
		const payload = this.sym.decryptAndHash(msg.subarray(DHLEN));
		const [c1, c2] = this.sym.split();
		this.state = "done";
		return { payload, send: c1, recv: c2, handshakeHash: this.sym.h };
	}
}

/** 响应方（电脑）。用 `s` 解密；对端静态公钥由消息 1 带来，调用方据此决定放不放行。 */
export class NoiseResponder {
	constructor({ s, prologue = EMPTY, ephemeral } = {}) {
		checkKeyPair(s, "s");
		this.s = s;
		this.e = ephemeral ?? null;
		this.re = null;
		this.rs = null;
		this.sym = new SymmetricState(PROTOCOL_NAME);
		this.sym.mixHash(prologue);
		this.sym.mixHash(s.pub); // 预消息 `<- s`
		this.state = "start";
	}
	/** 解消息 1。返回 { payload, rs }：rs 是发起方（手机）的静态公钥，**必须由调用方核对授权**。 */
	readMessage1(msg) {
		if (this.state !== "start") throw new Error("bad state");
		if (msg.length < DHLEN + DHLEN + TAGLEN + TAGLEN || msg.length > MAX_MESSAGE) throw new Error("bad handshake message");
		this.re = msg.subarray(0, DHLEN);
		this.sym.mixHash(this.re);
		this.sym.mixKey(x25519Dh(this.s.priv, this.re)); // es
		this.rs = this.sym.decryptAndHash(msg.subarray(DHLEN, DHLEN + DHLEN + TAGLEN)); // s
		this.sym.mixKey(x25519Dh(this.s.priv, this.rs)); // ss
		const payload = this.sym.decryptAndHash(msg.subarray(DHLEN + DHLEN + TAGLEN));
		this.state = "read1";
		return { payload, rs: this.rs };
	}
	/** <- e, ee, se，附带加密负载；返回 { msg, send, recv, handshakeHash }。 */
	writeMessage2(payload = EMPTY) {
		if (this.state !== "read1") throw new Error("bad state");
		this.e = this.e ?? x25519Generate();
		this.sym.mixHash(this.e.pub);
		this.sym.mixKey(x25519Dh(this.e.priv, this.re)); // ee
		this.sym.mixKey(x25519Dh(this.e.priv, this.rs)); // se
		const msg = concat(this.e.pub, this.sym.encryptAndHash(payload));
		const [c1, c2] = this.sym.split();
		this.state = "done";
		// 响应方：c1 用于接收（发起方→响应方），c2 用于发送
		return { msg, send: c2, recv: c1, handshakeHash: this.sym.h };
	}
}

export { equalBytes };
