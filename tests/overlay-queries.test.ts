import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

// The two ways of leaving the ~10,000 China Section 301 rows out of a read must return the same rows as the old `<>` query and
// must use the program index (the old form scanned the whole table).
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE tariff_overlays (id INTEGER PRIMARY KEY, program TEXT NOT NULL, data_as_of TEXT NOT NULL);
CREATE INDEX idx_overlay_program ON tariff_overlays(program);
CREATE INDEX idx_overlay_program_asof ON tariff_overlays(program, data_as_of);`);
const ins = db.prepare('INSERT INTO tariff_overlays (program, data_as_of) VALUES (?, ?)');
for (const [p, d, n] of [['sec232_steel', '2026-11-01', 3], ['sec301_forced_labor', '2026-11-05', 4], ['sec338_canada', '2026-10-01', 2], ['sec301_china', '2026-11-22', 500], ['sec301_china', '2026-11-20', 500]] as [string, string, number][])
  for (let i = 0; i < n; i++) ins.run(p, d);

let failures = 0;
const test = (name: string, fn: () => void) => {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n${e instanceof Error ? e.message : e}`);
  }
};
const range = `program < 'sec301_china' OR program > 'sec301_china'`;

test('the range form returns exactly the rows the old <> form did', () => {
  const a = db.prepare(`SELECT id FROM tariff_overlays WHERE program <> 'sec301_china' ORDER BY id`).all();
  const b = db.prepare(`SELECT id FROM tariff_overlays WHERE ${range} ORDER BY id`).all();
  assert.deepEqual(b, a);
  assert.equal(b.length, 9);
});
test('the range form uses an index on program', () => {
  const plan = JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM tariff_overlays WHERE ${range}`).all());
  assert.match(plan, /idx_overlay_program/);
  assert.doesNotMatch(plan, /SCAN tariff_overlays/);
});
test('the newest China date is one ordered index read', () => {
  const sql = `SELECT data_as_of AS d FROM tariff_overlays WHERE program = 'sec301_china' ORDER BY data_as_of DESC LIMIT 1`;
  assert.deepEqual({ ...(db.prepare(sql).get() as object) }, { d: '2026-11-22' });
  assert.match(JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()), /idx_overlay_program_asof/);
});
test('the grouped baseline query skips the China rows', () => {
  const rows = db.prepare(`SELECT substr(program, 1, 6) AS p, MAX(data_as_of) AS d FROM tariff_overlays WHERE ${range} GROUP BY substr(program, 1, 6)`).all() as { p: string; d: string }[];
  assert.deepEqual(rows.map((r) => ({ ...r })).sort((x, y) => x.p.localeCompare(y.p)), [{ p: 'sec232', d: '2026-11-01' }, { p: 'sec301', d: '2026-11-05' }, { p: 'sec338', d: '2026-10-01' }]);
});
if (failures) {
  console.log(`${failures} test(s) failed`);
  process.exit(1);
}
