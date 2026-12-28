/**
 * T-380: the key the LAN listener counts connections by (lib/relay/connector.js `maxDirectPerIp`). An IPv4 address
 * (v4-mapped too) is itself; an IPv6 address counts by its /64, since one host may use any address in its /64
 * (T-208 opens the encrypted LAN path on global IPv6). Anything else (such as "p2p") is kept as given.
 */
import { isIPv6 } from "node:net";

const expand = (ip) => {
	const [head, tail = ""] = ip.split("::");
	const a = head ? head.split(":") : [];
	const b = ip.includes("::") ? (tail ? tail.split(":") : []) : [];
	const groups = ip.includes("::") ? [...a, ...Array(8 - a.length - b.length).fill("0"), ...b] : a;
	return groups.map((g) => g.toLowerCase().padStart(4, "0"));
};

export function directIpKey(ip) {
	const s = String(ip ?? "");
	const v4 = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(s);
	if (v4) return v4[1];
	const bare = s.split("%")[0];
	if (!isIPv6(bare) || bare.includes(".")) return s;
	const zone = s.includes("%") ? `%${s.split("%")[1]}` : "";
	return `${expand(bare).slice(0, 4).join(":")}::/64${zone}`;
}
