#!/usr/bin/env node
// Full, lossless, read-only Firestore backup for the shared Brothers Outfit
// database (website + POS use the same project).
//
//   node scripts/firestore-backup.mjs backup  [--out <dir>] [--project <id>] [--concurrency 16]
//   node scripts/firestore-backup.mjs verify  <backup-dir>
//   node scripts/firestore-backup.mjs restore <backup-dir> --project <exact-id> [--mode only-missing|into-empty] [--apply]
//
// backup  : walks EVERY root collection and EVERY sub-collection recursively and
//           never writes to the database. Output is a new private directory with
//           documents.ndjson (one document per line) and manifest.json (counts per
//           collection path + SHA-256). Existing files are never overwritten.
// verify  : re-reads a backup and checks its SHA-256, line count and encoding.
// restore : dry-run unless --apply. It never updates or deletes a document:
//             only-missing (default) creates documents that do not exist yet;
//             into-empty refuses unless the target database has no documents.
//
// Credentials (first match wins): FIREBASE_SERVICE_ACCOUNT_JSON, or
// FIREBASE_ADMIN_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY, or
// GOOGLE_APPLICATION_CREDENTIALS, or FIRESTORE_EMULATOR_HOST with --project.
// A local .env file in the current directory is read without overriding the
// process environment.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { once } from 'node:events';
import { parseEnv } from 'node:util';
import { cert, getApps, initializeApp, applicationDefault } from 'firebase-admin/app';
import { DocumentReference, GeoPoint, Timestamp, getFirestore, FieldValue } from 'firebase-admin/firestore';

export const BACKUP_FORMAT = 'brothers-firestore-full-v1';
const TAG = '__fs';

// ── Lossless value encoding ───────────────────────────────────────────────────
export function encodeValue(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'bigint') return { [TAG]: 'int', v: value.toString() };
  if (typeof value === 'number') {
    if (Number.isNaN(value) || !Number.isFinite(value) || Object.is(value, -0)) return { [TAG]: 'double', v: String(Object.is(value, -0) ? '-0' : value) };
    return value;
  }
  if (value instanceof Timestamp) return { [TAG]: 'timestamp', s: value.seconds, n: value.nanoseconds };
  if (value instanceof GeoPoint) return { [TAG]: 'geopoint', lat: value.latitude, lng: value.longitude };
  if (value instanceof DocumentReference) return { [TAG]: 'ref', path: value.path };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { [TAG]: 'bytes', b64: Buffer.from(value).toString('base64') };
  if (value && typeof value.toArray === 'function' && value.constructor?.name === 'VectorValue') return { [TAG]: 'vector', v: value.toArray() };
  if (Array.isArray(value)) return value.map(encodeValue);
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = encodeValue(item);
    // A real map that happens to contain the tag key is escaped so decoding stays unambiguous.
    return Object.prototype.hasOwnProperty.call(value, TAG) ? { [TAG]: 'map', v: out } : out;
  }
  throw new Error(`Unsupported Firestore value type: ${typeof value}`);
}

export function decodeValue(value, db) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => decodeValue(item, db));
  if (Object.prototype.hasOwnProperty.call(value, TAG)) {
    switch (value[TAG]) {
      case 'int': return BigInt(value.v);
      case 'double': return value.v === '-0' ? -0 : Number(value.v);
      case 'timestamp': return new Timestamp(value.s, value.n);
      case 'geopoint': return new GeoPoint(value.lat, value.lng);
      case 'ref': return db.doc(value.path);
      case 'bytes': return Buffer.from(value.b64, 'base64');
      case 'vector': return FieldValue.vector(value.v);
      case 'map': return Object.fromEntries(Object.entries(value.v).map(([key, item]) => [key, decodeValue(item, db)]));
      default: throw new Error(`Unknown encoded type ${value[TAG]}`);
    }
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decodeValue(item, db)]));
}

// ── Setup ─────────────────────────────────────────────────────────────────────
function loadLocalEnv() {
  const file = path.resolve('.env');
  if (!existsSync(file)) return;
  const values = parseEnv(readFileSync(file, 'utf8'));
  for (const [key, value] of Object.entries(values)) if (process.env[key] === undefined) process.env[key] = value;
}

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (!item.startsWith('--')) { args._.push(item); continue; }
    const [key, inline] = item.slice(2).split('=');
    if (inline !== undefined) args[key] = inline;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) args[key] = argv[++i];
    else args[key] = true;
  }
  return args;
}

export function connect({ project } = {}) {
  const existing = getApps().find(app => app.name === 'firestore-backup');
  if (existing) return { db: getFirestore(existing), projectId: existing.options.projectId };
  let app;
  const emulator = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  if (emulator) {
    if (!project) throw new Error('--project is required with FIRESTORE_EMULATOR_HOST.');
    app = initializeApp({ projectId: project }, 'firestore-backup');
  } else if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const account = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    app = initializeApp({ credential: cert(account), projectId: account.project_id || account.projectId }, 'firestore-backup');
  } else if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
    let privateKey = process.env.FIREBASE_PRIVATE_KEY.trim().replace(/^['"]|['"]$/g, '').replace(/\\n/g, '\n');
    const projectId = (process.env.FIREBASE_ADMIN_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || project || '').trim();
    app = initializeApp({ credential: cert({ projectId, clientEmail: process.env.FIREBASE_CLIENT_EMAIL.trim(), privateKey }), projectId }, 'firestore-backup');
  } else if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    app = initializeApp({ credential: applicationDefault(), projectId: project }, 'firestore-backup');
  } else {
    throw new Error('No Firebase credentials found. Set FIREBASE_SERVICE_ACCOUNT_JSON (or the FIREBASE_* fields) in .env or the environment.');
  }
  const db = getFirestore(app);
  // BigInt keeps integer vs double distinction and values beyond 2^53 exact.
  db.settings({ useBigInt: true, ignoreUndefinedProperties: false });
  if (project && app.options.projectId && app.options.projectId !== project) {
    throw new Error(`--project ${project} does not match the credential's project ${app.options.projectId}.`);
  }
  return { db, projectId: app.options.projectId || project || 'unknown' };
}

// users/abc/orders -> users/{id}/orders
export const collectionKey = collectionPath => collectionPath.split('/').map((part, index) => index % 2 ? '{id}' : part).join('/');

function limiter(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active += 1;
    const { task, resolve, reject } = queue.shift();
    task().then(resolve, reject).finally(() => { active -= 1; next(); });
  };
  return task => new Promise((resolve, reject) => { queue.push({ task, resolve, reject }); next(); });
}

// ── Backup ────────────────────────────────────────────────────────────────────
export async function backupDatabase(db, { projectId = 'unknown', outDir, concurrency = 16, log = console.log } = {}) {
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replaceAll(':', '-').replace(/\.\d+Z$/, 'Z');
  const target = path.resolve(outDir || 'backups', `firestore-${projectId}-${stamp}`);
  await mkdir(target, { recursive: false, mode: 0o700 }).catch(async error => {
    if (error.code === 'ENOENT') { await mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await mkdir(target, { mode: 0o700 }); }
    else throw error;
  });
  const dataFile = path.join(target, 'documents.ndjson');
  const stream = createWriteStream(dataFile, { flags: 'wx', mode: 0o600 });
  stream.setMaxListeners(0);
  let streamError = null;
  stream.on('error', error => { streamError = error; });
  const hash = createHash('sha256');
  const write = async line => {
    if (streamError) throw streamError;
    hash.update(line);
    if (!stream.write(line)) await once(stream, 'drain');
  };

  // One consistent snapshot: every read uses the same readTime (Firestore keeps
  // one hour of versions). Falls back to latest reads where unsupported.
  // The snapshot time is the moment the backup starts, so every write made
  // before running the command is included. Waiting briefly keeps it safely
  // in the past for the server despite small clock differences.
  const readTime = Timestamp.fromMillis(Date.now() + 1);
  await new Promise(resolve => setTimeout(resolve, 1500));
  let consistent = true;
  const readDocs = async refs => {
    if (consistent) {
      try {
        return await db.runTransaction(tx => tx.getAll(...refs), { readOnly: true, readTime });
      } catch (error) {
        consistent = false;
        log(`Point-in-time reads unavailable (${error.code || error.message}); continuing with latest reads.`);
      }
    }
    return db.getAll(...refs);
  };

  const run = limiter(concurrency);
  const counts = {};
  let documents = 0;
  let missingParents = 0;

  async function walkCollection(collectionRef) {
    const refs = await collectionRef.listDocuments();
    const key = collectionKey(collectionRef.path);
    counts[key] = counts[key] || 0;
    for (let i = 0; i < refs.length; i += 300) {
      const chunk = refs.slice(i, i + 300);
      const snaps = await run(() => readDocs(chunk));
      for (const snap of snaps) {
        if (snap.exists) {
          await write(JSON.stringify({ p: snap.ref.path, d: encodeValue(snap.data()) }) + '\n');
          counts[key] += 1;
          documents += 1;
          if (documents % 1000 === 0) log(`… ${documents} documents`);
        } else {
          missingParents += 1;
        }
      }
    }
    // Sub-collections can hang off any document, including "missing" parents.
    await Promise.all(refs.map(ref => run(() => ref.listCollections())
      .then(subs => Promise.all(subs.map(walkCollection)))));
  }

  const roots = await db.listCollections();
  for (const collection of roots.sort((a, b) => a.id.localeCompare(b.id))) {
    log(`Backing up ${collection.id}`);
    await walkCollection(collection);
  }
  await new Promise((resolve, reject) => stream.end(error => error ? reject(error) : resolve()));
  const manifest = {
    format: BACKUP_FORMAT, projectId, createdAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    pointInTime: consistent ? readTime.toDate().toISOString() : null,
    documents, missingParentDocuments: missingParents, sha256: hash.digest('hex'),
    collections: Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))),
    file: 'documents.ndjson',
    notes: 'Integers are stored as {"__fs":"int"} and doubles as JSON numbers. Restore never updates or deletes documents.'
  };
  await writeFile(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await chmod(target, 0o700);
  return { directory: target, manifest };
}

// ── Verify ────────────────────────────────────────────────────────────────────
async function* readBackupLines(directory) {
  const lines = readline.createInterface({ input: createReadStream(path.join(directory, 'documents.ndjson')), crlfDelay: Infinity });
  for await (const line of lines) if (line) yield line;
}

export async function verifyBackup(directory) {
  const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  if (manifest.format !== BACKUP_FORMAT) throw new Error(`Unsupported backup format ${manifest.format}.`);
  const hash = createHash('sha256');
  let count = 0;
  const paths = new Set();
  for await (const line of readBackupLines(directory)) {
    hash.update(line + '\n');
    const row = JSON.parse(line);
    if (typeof row.p !== 'string' || row.p.split('/').length % 2 !== 0 || !row.d || typeof row.d !== 'object') throw new Error(`Invalid row ${count + 1}.`);
    if (paths.has(row.p)) throw new Error(`Duplicate document ${row.p}.`);
    paths.add(row.p);
    count += 1;
  }
  const sha256 = hash.digest('hex');
  if (sha256 !== manifest.sha256) throw new Error('SHA-256 mismatch: the backup file was modified or truncated.');
  if (count !== manifest.documents) throw new Error(`Document count mismatch: manifest ${manifest.documents}, file ${count}.`);
  return { ok: true, documents: count, sha256, projectId: manifest.projectId, createdAt: manifest.createdAt };
}

// ── Restore (never overwrites or deletes) ─────────────────────────────────────
export async function restoreBackup(db, directory, { mode = 'only-missing', apply = false, log = console.log } = {}) {
  await verifyBackup(directory);
  if (!['only-missing', 'into-empty'].includes(mode)) throw new Error('--mode must be only-missing or into-empty.');
  if (mode === 'into-empty') {
    for (const collection of await db.listCollections()) {
      if (!(await collection.limit(1).get()).empty) throw new Error(`Target is not empty (${collection.id}). Use --mode only-missing or an empty project.`);
    }
  }
  let created = 0, skipped = 0, pending = [];
  const failures = [];
  const flush = async () => {
    const refs = pending.map(row => db.doc(row.p));
    const snaps = refs.length ? await db.getAll(...refs) : [];
    const writer = apply ? db.bulkWriter() : null;
    snaps.forEach((snap, index) => {
      if (snap.exists) { skipped += 1; return; }
      created += 1;
      // create() fails instead of overwriting if the document appeared meanwhile.
      if (writer) writer.create(refs[index], decodeValue(pending[index].d, db)).catch(error => {
        created -= 1;
        if (error.code === 6) skipped += 1; else failures.push(`${refs[index].path}: ${error.message}`);
      });
    });
    if (writer) await writer.close();
    pending = [];
  };
  for await (const line of readBackupLines(directory)) {
    pending.push(JSON.parse(line));
    if (pending.length === 300) await flush();
  }
  await flush();
  if (failures.length) throw new Error(`${failures.length} documents could not be restored, e.g. ${failures[0]}`);
  log(`${apply ? 'Restored' : 'Would restore'} ${created} missing documents; ${skipped} already exist and were left unchanged.`);
  return { created, skipped, applied: apply };
}

// ── CLI ───────────────────────────────────────────────────────────────────────
async function main() {
  loadLocalEnv();
  const args = parseArgs(process.argv.slice(2));
  const [command, directory] = args._;
  if (command === 'backup') {
    const { db, projectId } = connect({ project: args.project });
    const { directory: out, manifest } = await backupDatabase(db, { projectId, outDir: args.out, concurrency: Number(args.concurrency) || 16 });
    console.log(JSON.stringify({ directory: out, projectId: manifest.projectId, documents: manifest.documents,
      pointInTime: manifest.pointInTime, sha256: manifest.sha256, collections: manifest.collections }, null, 2));
    return;
  }
  if (command === 'verify' && directory) {
    console.log(JSON.stringify(await verifyBackup(directory), null, 2));
    return;
  }
  if (command === 'restore' && directory) {
    if (!args.project) throw new Error('restore requires --project <exact target project id>.');
    const { db } = connect({ project: args.project });
    const manifest = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
    if (manifest.projectId !== args.project) console.warn(`Note: backup came from ${manifest.projectId}; restoring into ${args.project}.`);
    await restoreBackup(db, directory, { mode: args.mode || 'only-missing', apply: args.apply === true });
    if (args.apply !== true) console.log('Dry run only. Add --apply to write.');
    return;
  }
  console.error('Usage:\n  node scripts/firestore-backup.mjs backup [--out dir] [--project id]\n  node scripts/firestore-backup.mjs verify <backup-dir>\n  node scripts/firestore-backup.mjs restore <backup-dir> --project <id> [--mode only-missing|into-empty] [--apply]');
  process.exitCode = 1;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('firestore-backup.mjs')) {
  main().catch(error => { console.error(`Backup tool failed: ${error.message}`); process.exitCode = 1; });
}
