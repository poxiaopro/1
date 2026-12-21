// native/root on this Mac: builds root.c with its test and runs it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { fileURLToPath } from 'node:url';
const native = fileURLToPath(new URL('../../native/root/', import.meta.url));

test('the filesystem view', { skip: process.platform !== 'darwin' }, async t => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-root-')));
  try {
    const binary = path.join(scratch, 'unit');
    execFileSync('cc', ['-std=c11', '-D_DARWIN_C_SOURCE', '-O1', '-Wall', '-Wextra', '-Wno-unused-parameter', '-Werror',
      `${native}root.c`, `${native}test/unit.c`, '-o', binary]);
    const run = path.join(scratch, 'run');
    fs.mkdirSync(run);
    const result = spawnSync(binary, [run], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    await t.test('Unix domain socket in the virtual root', sub => {
      const denied = result.stdout.includes('Unix bind denied');
      if (denied && !process.env.CI) return sub.skip('Unix socket bind denied by host');
      assert.equal(denied, false);
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
