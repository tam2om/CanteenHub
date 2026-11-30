// @vitest-environment node
/**
 * Integration Tests - the ID formats used across Attarat's companies.
 *
 * IDs are not all AMCO ones. Besides AMCO and OMCO staff there are APCO staff
 * and short-term staff whose IDs carry hyphens: STM-AMCO-xxx and STM-OMCO-xxx.
 * Nothing in CanteenHub reads meaning into an ID's prefix - it is an opaque,
 * case-insensitive key - and these tests prove each of those formats goes all
 * the way through: employee import, roster import, signing in, an
 * administrator adding one by hand, and the lunch report.
 *
 * Every ID, name and password here is invented.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import app from '../../src/worker/index.js';
import { createTestDb, type TestD1Database } from '../helpers/d1.js';
import { readWorksheet } from '../../src/worker/lib/xlsx.js';
import {
  buildEmployeeWorkbook,
  buildRosterWorkbook,
  rosterRow,
} from '../helpers/xlsxFixture.js';
import {
  testEnv,
  seedEmployee,
  seedMenuDay,
  setEmployeePasswordDirect,
  jsonRequest,
  readJson,
  ROLE_ADMIN,
  type SeededEmployee,
} from '../helpers/fixtures.js';

const BASE = 'http://localhost';
const IMPORTS = `${BASE}/api/admin/imports`;

/** One of each company's format. */
const IDS = ['AMCO901', 'OMCO902', 'APCO903', 'STM-AMCO-904', 'STM-OMCO-905'] as const;

describe('Employee ID formats: AMCO, OMCO, APCO, STM-AMCO-xxx, STM-OMCO-xxx', () => {
  let db: TestD1Database;
  let env: ReturnType<typeof testEnv>;
  let admin: SeededEmployee;

  beforeEach(async () => {
    db = createTestDb();
    env = testEnv(db);
    admin = await seedEmployee(db, { amcoId: 'TEST900', roleId: ROLE_ADMIN });
  });

  const runImport = async (importType: 'employees' | 'roster', bytes: Uint8Array) => {
    const form = new FormData();
    form.set('import_type', importType);
    form.set('file', new File([bytes as unknown as BlobPart], `${importType}.xlsx`));
    const up = await app.request(IMPORTS, { method: 'POST', headers: { Cookie: admin.cookie }, body: form }, env);
    expect(up.status).toBe(201);
    const { id } = (await readJson(up)).data as { id: number };

    const validated = await readJson(
      await app.request(`${IMPORTS}/${id}/validate`, { method: 'POST', headers: { Cookie: admin.cookie } }, env)
    );
    const commit = await app.request(`${IMPORTS}/${id}/commit`, { method: 'POST', headers: { Cookie: admin.cookie } }, env);
    return { outcome: validated.data.outcome as string, commitStatus: commit.status };
  };

  const importAllFive = () =>
    runImport(
      'employees',
      buildEmployeeWorkbook(IDS.map((id) => [id, `Person ${id}`, 'Mining', 'Operations', 'Shift']))
    );

  const idOf = async (amcoId: string) =>
    (await db.prepare('SELECT id FROM employees WHERE amco_id = ?').bind(amcoId).first<{ id: number }>())?.id;

  it('the employee import accepts every format, and stores each exactly as written', async () => {
    const { outcome, commitStatus } = await importAllFive();
    expect(outcome).toBe('ready');
    expect(commitStatus).toBe(200);

    const stored = await db
      .prepare(`SELECT amco_id FROM employees WHERE amco_id <> 'TEST900' ORDER BY amco_id`)
      .all<{ amco_id: string }>();
    expect(stored.results.map((r) => r.amco_id)).toEqual([...IDS].sort());
  });

  it('the roster import matches every format to its employee', async () => {
    await importAllFive();

    // Two of them written in lowercase, as a real roster sheet might.
    const rows = IDS.map((id, i) =>
      rosterRow(i % 2 ? id.toLowerCase() : id, 3, 2027, { 1: 'Day', 2: 'Night', 3: 'Off' })
    );
    const { outcome, commitStatus } = await runImport('roster', buildRosterWorkbook(rows));
    expect(outcome).toBe('ready');
    expect(commitStatus).toBe(200);

    for (const id of IDS) {
      const entries = await db
        .prepare('SELECT COUNT(*) AS n FROM roster_entries WHERE employee_id = ?')
        .bind(await idOf(id))
        .first<{ n: number }>();
      expect(entries!.n, id).toBe(3);
    }
  });

  it.each(IDS)('%s can sign in, typed in any case', async (amcoId) => {
    await importAllFive();
    await setEmployeePasswordDirect(db, (await idOf(amcoId))!, 'fixture-pass');

    for (const typed of [amcoId, amcoId.toLowerCase()]) {
      const res = await app.request(
        `${BASE}/api/auth/login`,
        jsonRequest({ amco_id: typed, password: 'fixture-pass' }),
        env
      );
      expect(res.status, typed).toBe(200);
      expect((await readJson(res)).data.employee.amco_id).toBe(amcoId);
    }
  });

  it('an administrator can add one by hand, and a different case is still the same person', async () => {
    const add = (amco_id: string) =>
      app.request(
        `${BASE}/api/admin/employees`,
        jsonRequest({ amco_id, full_name: 'Short Term Worker', roster_type: 'regular' }, admin.cookie),
        env
      );

    expect((await add('STM-OMCO-906')).status).toBe(201);
    // The same ID in lowercase must not create a second person.
    expect((await add('stm-omco-906')).status).toBe(409);
  });

  it('the lunch report counts every format', async () => {
    // A Sunday, a regular working day; all five as regular employees.
    await runImport(
      'employees',
      buildEmployeeWorkbook(IDS.map((id) => [id, `Person ${id}`, 'Mining', 'Operations', 'Regular']))
    );
    await seedMenuDay(db, '2027-06-06', 'published');

    const res = await app.request(
      `${BASE}/api/admin/reports/lunch?date=2027-06-06`,
      { headers: { Cookie: admin.cookie } },
      env
    );
    const report = (await readJson(res)).data;
    // The admin plus the five; every one eligible and counted as a portion.
    expect(report.totals.eligible).toBe(6);
    expect(report.selections.option_1).toBe(6);
  });

  it('the downloadable employee template names these formats as valid', async () => {
    const res = await app.request(`${IMPORTS}/templates/employees.xlsx`, { headers: { Cookie: admin.cookie } }, env);
    expect(res.status).toBe(200);
    const sheet = await readWorksheet(await res.arrayBuffer(), 'Instructions');
    const text = sheet.rows.flatMap((r) => [...r.cells.values()]).join(' ');
    for (const example of ['AMCO123', 'OMCO123', 'APCO123', 'STM-AMCO-123', 'STM-OMCO-123']) {
      expect(text).toContain(example);
    }
  });
});
