/** T-240: bounded, partial list preferences. No paths, credentials or session content. */
export const defaultSessionView = () => ({ grouping: "project", sort: "activity", manualOrder: {}, projects: [] });
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
// eslint-disable-next-line no-control-regex
const text = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f-\u009f]/u.test(v);
const strings = (v, count, size) => Array.isArray(v) && v.length <= count && v.every((s) => text(s, size));

/** Null means invalid. All fields validate before anything is applied; unknown fields are refused. */
export function patchSessionView(current, patch) {
	if (!object(patch) || Object.keys(patch).some((k) => !["grouping", "sort", "manualOrder", "projects"].includes(k))) return null;
	if ("grouping" in patch && !["project", "folder", "computer", "agent", "time"].includes(patch.grouping)) return null;
	if ("sort" in patch && !["activity", "created"].includes(patch.sort)) return null;
	if ("projects" in patch && !strings(patch.projects, 200, 255)) return null;
	if ("manualOrder" in patch && (!object(patch.manualOrder) || Object.entries(patch.manualOrder).some(([k, v]) =>
		!(k === "time" || (k.startsWith("n:") && text(k, 200))) || !strings(v, 5000, 600)))) return null;
	const orders = { ...current.manualOrder, ...patch.manualOrder };
	if (Object.keys(orders).length > 201 || Object.values(orders).reduce((n, v) => n + v.length, 0) > 10000) return null;
	return {
		...current, ...patch,
		projects: [...new Set(patch.projects ?? current.projects)],
		// An empty list clears that order (sort picked again), so stale keys never count towards the cap.
		manualOrder: Object.fromEntries(Object.entries(orders).filter(([, v]) => v.length > 0).map(([k, v]) => [k, [...new Set(v)]])),
	};
}
