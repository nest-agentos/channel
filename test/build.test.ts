import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';

test('bundles a captured Channel using the release revisions and clean state', t => {
    const root = mkdtempSync(join(tmpdir(), 'channel-build-'));
    t.after(() => rmSync(root, {recursive: true, force: true}));
    const channel = join(root, 'channel');
    const script = join(channel, 'deploy/build.mjs');
    const hostEntry = join(channel, 'plugins/nestos/host.ts');
    const esbuild = createRequire(import.meta.url).resolve('esbuild/package.json');
    for (const directory of [dirname(script), dirname(hostEntry), join(channel, 'node_modules')])
        mkdirSync(directory, {recursive: true});
    symlinkSync(dirname(esbuild), join(channel, 'node_modules/esbuild'), 'junction');
    copyFileSync(new URL('../deploy/build.mjs', import.meta.url), script);
    for (const file of [hostEntry, join(channel, 'wechat.ts')]) writeFileSync(file, 'export const bundled = true;\n');

    const hostRevision = 'a'.repeat(40), channelRevision = 'b'.repeat(40);
    for (const committed of [true, false]) {
        execFileSync(process.execPath, [script, '--captured', hostRevision, channelRevision, String(committed)], {cwd: channel});
        const manifest = JSON.parse(readFileSync(join(channel, 'dist/build.json'), 'utf8'));
        assert.deepEqual(manifest, {hostRevision, channelRevision, committed});
    }
});
