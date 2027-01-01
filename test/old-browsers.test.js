// The app starts in Chrome or Android System WebView 94 or newer (index.html says
// so if it is older; the decoder has class static blocks). A phone without Google
// Play may well have one that old, and there a newer function without a fallback
// breaks things nobody notices here. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Newer than Chrome 94, or nearly. (AbortSignal.timeout is, too, but has a fallback.)
const NEWER = /\.at\(|\.(?:findLast|findLastIndex|toSorted|toReversed|toSpliced|group)\(|\bstructuredClone\(|\bObject\.(?:hasOwn|groupBy)\(|\bMap\.groupBy\(|\bArray\.fromAsync\(|\bPromise\.(?:withResolvers|try)\(|\bAbortSignal\.any\(/;

test('no function that older browsers lack', () => {
    const found = [];
    for (const file of readdirSync(root).filter(f => f.endsWith('.js'))) {
        readFileSync(join(root, file), 'utf8').split('\n').forEach((line, i) => {
            if (NEWER.test(line.replace(/\/\/.*/, ''))) found.push(`${file}:${i + 1}: ${line.trim()}`);
        });
    }
    assert.deepEqual(found, []);
});
