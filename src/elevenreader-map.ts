// Local one-time import. No public upload endpoint or EPUB storage.
import { readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fetchTransport } from './connectors/registry.js';
import { decryptCredential, getAccount, getMatch, stillLinkedAs } from './connectors/store.js';
import { mappingSource } from './connectors/elevenreader.js';
import { buildChapterMap, buildReadingMap, chapterCode, readingMap, wordOffset } from './connectors/elevenreader-map.js';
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
  const epub = file.startsWith('chapters:') ? null : readBook(file);
  const { length, offset, html } = await mappingSource(decryptCredential(account, db), fetchTransport, externalId);
  const map = epub ? await buildReadingMap(epub, html, length, document)
    : buildChapterMap(file, html, length, document);
  const bytes = Buffer.from(JSON.stringify(map));
  withTransaction(db, () => {
    if (!stillLinkedAs(db, account) || getMatch(db, userId, 'elevenreader', document)?.external_id !== externalId) {
      throw Error('The link or match changed. Try again.');
    }
    if (!epub && readingMap({ db, userId, document }, externalId, length)?.rows.some(([p]) => p.includes('/text()'))) {
      throw Error('A full word map already exists. Keeping it.');
    }
    saveEpubMap({ db, userId }, 'elevenreader', externalId, new Map([['words-v1', bytes]]));
  });
  const reader = db.prepare(`SELECT percentage, progress FROM progress WHERE user_id=? AND document=?
    AND device_id <> 'elevenreader' AND progress LIKE '/body%DocFragment%' ORDER BY change_seq DESC LIMIT 1`)
    .get(userId, document) as { percentage: number; progress: string } | undefined;
  console.log('Map saved. No reading position changed.');
  const size = epub ? { positions: map.rows.reduce((n, [, pairs]) => n + pairs.length / 2, 0) }
    : { matchedChapters: map.rows.length / 2 };
  console.log({ ...size, listening: offset,
    estimate: reader && Math.floor(reader.percentage * length), mapped: reader && wordOffset(map, reader.progress) });
}

function readBook(file: string) {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > 200 * 1024 * 1024) throw Error('Expected an EPUB file up to 200 MiB.');
  return readFileSync(file);
}

try {
  if (process.argv[2] === '--chapter-code') {
    console.log(await chapterCode(readBook(process.argv[3])));
  } else {
    if (!process.env.DATABASE_PATH || !statSync(process.env.DATABASE_PATH).isFile()) throw Error('Missing database.');
    const db = new DatabaseSync(process.env.DATABASE_PATH);
    try { db.exec('PRAGMA busy_timeout=5000'); await main(db); } finally { db.close(); }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Map import failed.');
  process.exitCode = 1;
}
