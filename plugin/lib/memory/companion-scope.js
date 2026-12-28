/**
 * T-357 (D127): one memory scope per companion of the phone's camp, `companion:<key>`, in the same database, archive
 * and deletion rules as every other memory (store.js, recover.js, purge.js). `work`, `life` and `shared` never
 * include it: a row of hers is read only by naming its scope.
 *
 * A database made before this has a CHECK on the three old scopes. It is rebuilt once, in one transaction, when the
 * first memory of a companion is written; until then nothing changes on disk.
 */
export const COMPANION_KEY = /^[a-z0-9][a-z0-9-]{2,63}$/;
const PREFIX = "companion:";

export const companionScope = (key) => {
	if (typeof key !== "string" || !COMPANION_KEY.test(key)) throw new Error("invalid companion key");
	return PREFIX + key;
};
export const isCompanionScope = (scope) =>
	typeof scope === "string" && scope.startsWith(PREFIX) && COMPANION_KEY.test(scope.slice(PREFIX.length));

const OLD_CHECK = "CHECK (scope IN ('work','life','shared'))";
/** The scope column's CHECK in a new database. */
export const SCOPE_CHECK = "CHECK (scope IN ('work','life','shared') OR scope LIKE 'companion:%')";

/** Let `memory` hold companion scopes. Returns whether the table had to be rebuilt. Ids and their counter stay. */
export function allowCompanionScopes(db) {
	const sql = String(db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory'`).get()?.sql ?? "");
	if (sql.includes(SCOPE_CHECK)) return false;
	if (!sql.includes(OLD_CHECK)) throw new Error("the memory table has an unknown shape");
	const create = sql.replace(/^CREATE TABLE\s+"?memory"?/i, "CREATE TABLE memory_next").replace(OLD_CHECK, SCOPE_CHECK);
	const indexes = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory' AND sql IS NOT NULL`).all().map((r) => r.sql);
	const columns = db.prepare(`PRAGMA table_info(memory)`).all().map((r) => r.name).join(", ");
	const last = db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'memory'`).get()?.seq;
	db.exec("BEGIN IMMEDIATE");
	try {
		db.exec(create);
		db.exec(`INSERT INTO memory_next (${columns}) SELECT ${columns} FROM memory`);
		db.exec("DROP TABLE memory");
		db.exec("ALTER TABLE memory_next RENAME TO memory");
		for (const index of indexes) db.exec(index);
		if (last !== undefined) {
			// An id is never given twice, also not one whose row was deleted: the archive and the purge list go by id.
			db.exec(`DELETE FROM sqlite_sequence WHERE name = 'memory'`);
			db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('memory', ?)`).run(last);
		}
		db.exec("COMMIT");
	} catch (err) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* already rolled back */
		}
		throw err;
	}
	return true;
}
