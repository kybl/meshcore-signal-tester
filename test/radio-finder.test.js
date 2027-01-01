// Finding radios in the local network: the question sent to everybody, and what
// is read from the answers. The answers are put together the way the radio's
// firmware does it (mdns.c of ESP-IDF 4.4): every name that is already in the
// packet is replaced by a pointer to it. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RADIO_QUESTION, radiosIn } from '../radio-finder.js';

const SERVICE = ['_meshcore', '_tcp', 'local'];
const bytes = text => [...new TextEncoder().encode(text)];
const u16 = n => [n >> 8, n & 255];

// A DNS packet. records: [owner, kind, content], content = bytes or a function
// that gets `name`, with which it can write names, too.
function packet(records, { questions = 0, flags = 0x8400 } = {}) {
    const out = [...u16(0), ...u16(flags), ...u16(questions), ...u16(records.length), 0, 0, 0, 0];
    const known = new Map();
    const name = parts => {
        for (let i = 0; i < parts.length; i++) {
            const rest = parts.slice(i).join('.').toLowerCase();
            if (known.has(rest)) { out.push(...u16(0xc000 | known.get(rest))); return; }
            known.set(rest, out.length);
            out.push(bytes(parts[i]).length, ...bytes(parts[i]));
        }
        out.push(0);
    };
    for (let i = 0; i < questions; i++) { name(SERVICE); out.push(...u16(12), ...u16(1)); }
    for (const [owner, kind, content] of records) {
        name(owner);
        out.push(...u16(kind), ...u16(0x8001), 0, 0, 0, 120, 0, 0);
        const start = out.length;
        if (typeof content === 'function') content(name, out); else out.push(...content);
        out.splice(start - 2, 2, ...u16(out.length - start));
    }
    return Uint8Array.from(out);
}
const txt = pairs => Object.entries(pairs).flatMap(([k, v]) => { const b = bytes(`${k}=${v}`); return [b.length, ...b]; });
const srv = (port, host) => (name, out) => { out.push(0, 0, 0, 0, ...u16(port)); name([host, 'local']); };

// What a radio answers (examples/companion_radio/main.cpp, firmware v1.19.0)
const radio = ({ node = 'Kýbl V4', service = 'meshcore_KblV4', port = 5000, ip = [192, 168, 1, 37], about = {} } = {}) => [
    [SERVICE, 12, name => name([service, ...SERVICE])],
    [[service, ...SERVICE], 33, srv(port, service)],
    [[service, ...SERVICE], 16, txt({
        'node-name': node, 'firmware-version': 'v1.19.0-1a2b3c4', 'protocol-version': 13,
        'build-date': 'Dec 12 2026', 'build-time': '10:11:12', ...about })],
    ...(ip ? [[[service, 'local'], 1, ip]] : []),
];
const KYBL = { service: 'meshcore_KblV4', name: 'Kýbl V4', host: '192.168.1.37', port: 5000, firmware: 'v1.19.0-1a2b3c4' };

test('the question: who offers _meshcore._tcp?', () => {
    assert.deepEqual([...RADIO_QUESTION], [...packet([], { questions: 1, flags: 0 })]);
});

test('the answer of a radio', () => {
    assert.deepEqual(radiosIn(packet(radio()), '192.168.1.37'), [KYBL]);
});

test('a packet that begins in the middle of a buffer, and one that repeats the question', () => {
    const p = packet(radio(), { questions: 1 }), big = new Uint8Array(p.length + 7);
    big.set(p, 7);
    assert.deepEqual(radiosIn(big.subarray(7), '192.168.1.37'), [KYBL]);
});

test('the address comes from the answer, or else from the sender', () => {
    assert.equal(radiosIn(packet(radio()), '192.168.1.1')[0].host, '192.168.1.37');
    assert.equal(radiosIn(packet(radio({ ip: null })), '192.168.1.38')[0].host, '192.168.1.38');
});

test('a radio that says little about itself', () => {
    const bare = [[SERVICE, 12, name => name(['meshcore_Hill', ...SERVICE])], [['meshcore_Hill', ...SERVICE], 33, srv(5001, 'x')]];
    assert.deepEqual(radiosIn(packet(bare), '10.0.0.2'),
        [{ service: 'meshcore_Hill', name: 'Hill', host: '10.0.0.2', port: 5001, firmware: '' }]);
    // A node whose name has no letter or digit that may be used here
    assert.equal(radiosIn(packet(radio({ node: '', service: 'meshcore_' })), '10.0.0.2')[0].name, 'MeshCore');
    assert.equal(radiosIn(packet(radio({ node: '🐕 = 🐈', service: 'meshcore_' })), '10.0.0.2')[0].name, '🐕 = 🐈');
});

test('two radios in one packet', () => {
    const found = radiosIn(packet([...radio(), ...radio({ node: 'B', service: 'meshcore_B', ip: [192, 168, 1, 40] })]), '192.168.1.1');
    assert.deepEqual(found.map(r => [r.name, r.host]), [['Kýbl V4', '192.168.1.37'], ['B', '192.168.1.40']]);
});

test('others, who offer something else', () => {
    const printer = ['Printer', '_ipp', '_tcp', 'local'];
    assert.deepEqual(radiosIn(packet([[printer.slice(1), 12, name => name(printer)], [printer, 33, srv(631, 'printer')],
        [printer, 16, [0]], [['printer', 'local'], 1, [192, 168, 1, 9]]]), '192.168.1.9'), []);
    assert.deepEqual(radiosIn(RADIO_QUESTION, '192.168.1.5'), []);   // another phone's question
});

test('damaged packets', () => {
    const whole = packet(radio());
    for (let n = 0; n < whole.length; n++) assert.deepEqual(radiosIn(whole.subarray(0, n), 'x'), [], `cut at ${n}`);
    // A name that points to itself, and two that point to each other
    const loop = Uint8Array.from([0, 0, 132, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0xc0, 12, 0, 12, 0, 1, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(radiosIn(loop, 'x'), []);
    assert.deepEqual(radiosIn(Uint8Array.from([...loop.subarray(0, 12), 0xc0, 14, 0xc0, 12]), 'x'), []);
    // Anything at all: no error, and it ends
    let seed = 1;
    const random = () => (seed = seed * 48271 % 2147483647) % 256;
    for (let i = 0; i < 3000; i++) {
        const p = Uint8Array.from(whole);
        for (let k = 0; k < 4; k++) p[(random() * 256 + random()) % p.length] = random();
        for (const r of radiosIn(p, 'x')) assert.equal(typeof r.name + typeof r.host + typeof r.port, 'stringstringnumber');
    }
});
