import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { expect, it } from 'vitest'

/* 0060 records on each font file the workspace whose library holds it, so the
   owner lookup still answers once the font leaves the library. */
it('backfills the workspace of library font files only, and is safe to re-run', async () => {
  const db = new PGlite()
  try {
    await db.exec(`
      CREATE TABLE assets (id text PRIMARY KEY, canvas_id text);
      CREATE TABLE fonts (id text PRIMARY KEY, workspace_id text, asset_id text NOT NULL);
      INSERT INTO assets VALUES ('ws-font', null), ('personal-font', null), ('two-libraries', null),
        ('two-rows-one-ws', null), ('canvas-image', 'c1'), ('photo', null);
      INSERT INTO fonts VALUES ('f1', 'wsA', 'ws-font'), ('f2', null, 'personal-font'),
        ('f3', 'wsA', 'two-libraries'), ('f4', 'wsB', 'two-libraries'),
        ('f5', 'wsB', 'two-rows-one-ws'), ('f6', 'wsB', 'two-rows-one-ws'), ('f7', 'wsA', 'canvas-image');
    `)
    const migration = await readFile('server/db/migrations/0060_asset_font_workspace.sql', 'utf8')
    const owners = async () => (await db.query('SELECT id, workspace_id FROM assets ORDER BY id')).rows
    const expected = [
      { id: 'canvas-image', workspace_id: null },
      { id: 'personal-font', workspace_id: null },
      { id: 'photo', workspace_id: null },
      { id: 'two-libraries', workspace_id: null },
      { id: 'two-rows-one-ws', workspace_id: 'wsB' },
      { id: 'ws-font', workspace_id: 'wsA' },
    ]
    await db.exec(migration)
    expect(await owners()).toEqual(expected)

    /* a removed font keeps what was recorded when it runs again */
    await db.exec("DELETE FROM fonts WHERE id = 'f1'")
    await db.exec(migration)
    expect(await owners()).toEqual(expected)
  } finally {
    await db.close()
  }
})
