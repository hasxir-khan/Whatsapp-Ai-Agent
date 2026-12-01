#!/usr/bin/env node
// Deliberately run real subprocess, SQLite and containment tests on the host;
// never turn a Linux run into a claim that NTFS or Job Objects were exercised.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'Windows smoke '));
process.on('exit', () => fs.rmSync(temp, { force: true, recursive: true }));
// Never inherit the operator's dotenv, database URLs, session or provider keys.
const env = Object.fromEntries(
  [
    'PATH',
    'HOME',
    'USERPROFILE',
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'APPDATA',
    'LOCALAPPDATA',
    'npm_execpath',
  ]
    .filter((k) => process.env[k])
    .map((k) => [k, process.env[k]])
);
Object.assign(env, {
  TEMP: temp,
  TMP: temp,
  TMPDIR: temp,
  ENV_FILE: path.join(temp, 'absent.env'),
  DRY_RUN: '1',
});
console.log(
  `Windows smoke — ${process.platform === 'win32' ? 'native Windows' : 'portable checks only; rerun on Windows'} · Node ${process.versions.node}`
);
for (const [label, files] of [
  ['Worker startup, path and storage faults, doctor', ['100-windows-storage']],
  ['Database checkpoint, crash/reopen, backup and restore', ['87-db-durability', '88-db-backups']],
  [
    'Local Control startup, private diagnostics and process containment',
    ['93-local-control', '94-local-first-run', '95-local-processes'],
  ],
]) {
  const r = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', ...files.map((f) => `test/${f}.test.js`)],
    {
      env,
      cwd: root,
      encoding: 'utf8',
      timeout: 360_000,
      maxBuffer: 8 * 1024 * 1024,
    }
  );
  // Don't echo child stderr, raw assertions, paths, QR or environment values.
  for (const line of (r.stdout || '').split('\n'))
    if (line.includes('# SKIP')) console.log(line.slice(line.indexOf('# SKIP')));
  console.log(`${r.status === 0 ? 'PASS' : 'FAIL'}: ${label}`);
  if (r.status !== 0) {
    process.exitCode = 1;
    console.log('Isolate with node --test ' + files.map((f) => `test/${f}.test.js`).join(' '));
  }
}
