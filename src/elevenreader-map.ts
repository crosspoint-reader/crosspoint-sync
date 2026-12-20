// Local one-time import. No public upload endpoint or EPUB storage.
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fetchTransport } from './connectors/registry.js';
import { decryptCredential, getAccount, getMatch, stillLinkedAs } from './connectors/store.js';
import { mappingSource } from './connectors/elevenreader.js';
import { buildReadingMap } from './connectors/elevenreader-map.js';
import { saveEpubMap } from './connectors/bookfusion-epub.js';
import { withTransaction } from './db/db.js';

async function main(db: DatabaseSync) {
  const [, , username, file, doc] = process.argv;
  if (!username || !file) throw Error('Usage: elevenreader-map.js USER EPUB_FILE [DOCUMENT]');
  const choices = db.prepare(`SELECT m.user_id AS userId, m.document, m.external_id AS externalId, d.title
    FROM connector_matches m JOIN users u ON u.id=m.user_id LEFT JOIN documents d USING(user_id,document)
    WHERE m.connector_id='elevenreader' AND m.external_id IS NOT NULL AND u.username=?`).all(username) as
    { userId: number; document: string; externalId: string; title: string | null }[];
  const choice = doc ? choices.find(m => m.document === doc) : choices.length === 1 ? choices[0] : null;
  if (!choice) {
    for (const m of choices) console.log(m.document, JSON.stringify(m.title));
    throw Error(choices.length ? 'Run again with the document ID as the last argument.' : 'Match the book in ElevenReader first.');
  }
  const { userId, document, externalId } = choice;
  const account = getAccount(db, userId, 'elevenreader');
  if (!account?.enabled || account.status !== 'ok') throw Error('Link ElevenReader first.');
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 200 * 1024 * 1024) throw Error('Expected an EPUB file up to 200 MiB.');
  const epub = readFileSync(file);
  const { length, html } = await mappingSource(decryptCredential(account, db), fetchTransport, externalId);
  const map = await buildReadingMap(epub, html, length, document);
  const bytes = Buffer.from(JSON.stringify(map));
  withTransaction(db, () => {
    if (!stillLinkedAs(db, account) || getMatch(db, userId, 'elevenreader', document)?.external_id !== externalId) {
      throw Error('The link or match changed. Try again.');
    }
    saveEpubMap({ db, userId }, 'elevenreader', externalId, new Map([['words-v1', bytes]]));
  });
  console.log('Map saved. No reading position changed.');
}

try {
  if (!process.env.DATABASE_PATH || !statSync(process.env.DATABASE_PATH).isFile()) throw Error('Missing database.');
  const db = new DatabaseSync(process.env.DATABASE_PATH);
  try { db.exec('PRAGMA busy_timeout=5000'); await main(db); } finally { db.close(); }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Map import failed.');
  process.exitCode = 1;
}
