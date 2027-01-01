// Unit tests for the CSV import/export format (csv.js). These guard data
// integrity: a broken round-trip silently corrupts a user's captured history.
// Run with `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CSV_HEADER, escapeCsvValue, parseCsvLine, splitCsvRecords, buildCsv, parseCsv, receptionKey, savedHashes } from '../csv.js';

// ---- escapeCsvValue -------------------------------------------------------

test('escapeCsvValue: null/undefined/empty become an empty field', () => {
    assert.equal(escapeCsvValue(null), '');
    assert.equal(escapeCsvValue(undefined), '');
    assert.equal(escapeCsvValue(''), '');
});

test('escapeCsvValue: plain values pass through; specials get quoted (RFC 4180)', () => {
    assert.equal(escapeCsvValue('hello'), 'hello');
    assert.equal(escapeCsvValue(42), '42');
    assert.equal(escapeCsvValue('a,b'), '"a,b"');
    assert.equal(escapeCsvValue('say "hi"'), '"say ""hi"""');   // quotes doubled
    assert.equal(escapeCsvValue('line1\nline2'), '"line1\nline2"');
    assert.equal(escapeCsvValue('a\rb'), '"a\rb"');
});

// ---- parseCsvLine ---------------------------------------------------------

test('parseCsvLine: splits fields, honours quotes and escaped quotes', () => {
    assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
    assert.deepEqual(parseCsvLine('a,,c'), ['a', '', 'c']);       // empty middle field
    assert.deepEqual(parseCsvLine('a,b,'), ['a', 'b', '']);       // trailing empty
    assert.deepEqual(parseCsvLine('"a,b",c'), ['a,b', 'c']);      // quoted delimiter
    assert.deepEqual(parseCsvLine('"say ""hi""",x'), ['say "hi"', 'x']); // escaped quotes
});

test('field round-trip: parseCsvLine(escapeCsvValue(v)) recovers v (commas/quotes)', () => {
    for (const v of ['plain', 'a,b,c', 'has "quotes"', 'mix, "both"', '', '42']) {
        assert.deepEqual(parseCsvLine(escapeCsvValue(v)), [String(v)]);
    }
});

// ---- splitCsvRecords (quote-aware record boundaries) ----------------------

test('splitCsvRecords: plain newlines split records', () => {
    assert.deepEqual(splitCsvRecords('a,b\r\nc,d'), ['a,b', 'c,d']);
    assert.deepEqual(splitCsvRecords('a\nb\nc'), ['a', 'b', 'c']);   // bare \n too
});

test('splitCsvRecords: a newline inside quotes does NOT split the record', () => {
    assert.deepEqual(splitCsvRecords('a,"x\ny",b'), ['a,"x\ny",b']);
    assert.deepEqual(splitCsvRecords('"line1\r\nline2",z\r\nnext'), ['"line1\r\nline2",z', 'next']);
});

test('splitCsvRecords: escaped "" inside a quoted field keeps quote state', () => {
    // the "" is two toggles (net inside); the following newline must still split
    assert.deepEqual(splitCsvRecords('"say ""hi""",a\nb'), ['"say ""hi""",a', 'b']);
});

test('a text field containing a newline round-trips through build → parse', () => {
    const obs = [{ time: Date.UTC(2026, 0, 1), type: 'GRP_TXT', hash: 'H', rawId: 'AA',
                   snr: 1, rssi: -90, rawHex: '', lat: 50, lon: 14,
                   text: 'first line\nsecond line', sender: 'S' }];
    const { ok, rows } = parseCsv(buildCsv({ observations: obs }));
    assert.ok(ok);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].csvText, 'first line\nsecond line');   // newline survived
    assert.equal(rows[0].lat, 50);
});

// ---- header stability -----------------------------------------------------

test('CSV_HEADER is stable (old exports must keep importing)', () => {
    // The original columns never change; new ones are only ever appended.
    assert.deepEqual(CSV_HEADER.slice(0, 12), [
        'time', 'type', 'hash', 'repeater', 'snr', 'uplink_snr',
        'rssi', 'raw_hex', 'lat', 'lon', 'text', 'sender',
    ]);
    assert.deepEqual(CSV_HEADER.slice(12), ['hop_snr']);
});

// ---- build → parse round-trip --------------------------------------------

test('observations round-trip through build → parse', () => {
    const t = Date.UTC(2026, 0, 2, 3, 4, 5);
    const obs = [
        { time: t, type: 'GRP_TXT', hash: 'H1', rawId: '5E9F', snr: 7, rssi: -95,
          rawHex: 'ab12', lat: 50.1, lon: 14.4, text: 'hi, there', sender: 'A' },
        { time: t + 1000, type: 'ADVERT', hash: 'H2', rawId: '12AB', snr: -3.5, rssi: -110,
          rawHex: 'cd34', lat: null, lon: null, text: '', sender: '' },
    ];
    const { ok, rows } = parseCsv(buildCsv({ observations: obs }));
    assert.ok(ok);
    assert.equal(rows.length, 2);

    assert.equal(rows[0].hash, 'H1');
    assert.equal(rows[0].repeater, '5E9F');
    assert.equal(rows[0].type, 'GRP_TXT');
    assert.equal(rows[0].time, t);
    assert.equal(rows[0].snr, 7);
    assert.equal(rows[0].rssi, -95);
    assert.equal(rows[0].rawHex, 'ab12');
    assert.equal(rows[0].lat, 50.1);
    assert.equal(rows[0].lon, 14.4);
    assert.equal(rows[0].csvText, 'hi, there');   // comma survived quoting
    assert.equal(rows[0].csvSender, 'A');

    assert.equal(rows[1].snr, -3.5);
    assert.equal(rows[1].lat, null);              // empty lat/lon → null
    assert.equal(rows[1].lon, null);
});

test('missing rssi/snr round-trip as null, and 0 is a real value', () => {
    // Repeater-neighbour and Trace rows have no RSSI; a fabricated −100
    // default used to appear on every export→import round trip.
    const obs = [{ time: Date.UTC(2026, 0, 1), type: 'X', hash: 'H', rawId: 'AA',
                   snr: 1, rssi: null, rawHex: '', lat: null, lon: null },
                 { time: Date.UTC(2026, 0, 1) + 1000, type: 'X', hash: 'H2', rawId: 'AA',
                   snr: 0, rssi: 0, rawHex: '', lat: null, lon: null }];
    const { rows } = parseCsv(buildCsv({ observations: obs }));
    assert.equal(rows[0].rssi, null, 'empty rssi stays null');
    assert.equal(rows[1].snr, 0, 'a real 0 survives');
    assert.equal(rows[1].rssi, 0, 'a real 0 survives');
});

test('a sent row with a null snr does not abort the export', () => {
    const csv = buildCsv({
        observations: [{ time: Date.UTC(2026, 0, 1), type: 'X', hash: 'H', rawId: 'AA', snr: 1, rssi: -90 }],
        sentRows: [{ time: Date.UTC(2026, 0, 1), snr: null, col: 'AA', label: 'x' }],
    });
    const { rows, sentRows } = parseCsv(csv);
    assert.equal(rows.length, 1, 'the observation still exported');
    assert.equal(sentRows.length, 1);
    assert.equal(sentRows[0].remoteSnr, null);
});

test('contacts round-trip through the "# CONTACT," comment lines', () => {
    const contacts = [
        { pubKeyFullHex: 'deadbeef', name: 'Node, One', lat: 50.0, lon: 14.0 },
        { pubKeyFullHex: 'cafe', name: '', lat: 0, lon: 0 },
    ];
    const parsed = parseCsv(buildCsv({ contacts, observations: [
        { time: Date.UTC(2026, 0, 1), type: 'X', hash: 'H', rawId: 'AA', snr: 0, rssi: -90 },
    ] }));
    assert.equal(parsed.contacts.length, 2);
    assert.equal(parsed.contacts[0].pubKeyFullHex, 'deadbeef');
    assert.equal(parsed.contacts[0].name, 'Node, One');   // comma in name survived
    assert.equal(parsed.contacts[0].lat, 50.0);
    assert.equal(parsed.contacts[1].name, null);          // empty name → null
});

test('sentRows are separated from observation rows on parse', () => {
    const text = buildCsv({
        observations: [{ time: Date.UTC(2026, 0, 1), type: 'X', hash: 'H', rawId: 'AA', snr: 1, rssi: -90 }],
        sentRows: [{ time: Date.UTC(2026, 0, 1, 1), col: '5E9F', snr: 4.25, lat: 50, lon: 14, label: 'Repeater 1' }],
    });
    const { ok, rows, sentRows } = parseCsv(text);
    assert.ok(ok);
    assert.equal(rows.length, 1);
    assert.equal(sentRows.length, 1);
    assert.equal(sentRows[0].repeater, '5E9F');
    // Sent SNR is written to the uplink_snr column (parsed back as remoteSnr;
    // the importer reads remoteSnr ?? snr), so the plain snr column is empty (0) here.
    assert.equal(sentRows[0].remoteSnr, 4.25);
    assert.equal(sentRows[0].csvText, 'Repeater 1');   // label lands in the text column
});

// ---- malformed / edge cases ----------------------------------------------

test('empty or header-only input reports ok:false', () => {
    assert.equal(parseCsv('').ok, false);
    assert.equal(parseCsv('').error, 'empty');
});

test('a header missing required columns reports a format error', () => {
    const bad = 'foo,bar\r\n1,2';
    const r = parseCsv(bad);
    assert.equal(r.ok, false);
    assert.equal(r.error, 'format');
});

test('rows with an unparseable time are skipped and counted, not fatal', () => {
    const text = [
        CSV_HEADER.join(','),
        'not-a-date,X,H0,AA,1,,-90,,,,,',
        new Date(Date.UTC(2026, 0, 1)).toISOString() + ',X,H1,AA,1,,-90,,,,,',
        CSV_HEADER.join(','),      // two files put together: nothing is missing
        new Date(Date.UTC(2026, 0, 2)).toISOString() + ',X,H2,AA,1,,-90,,,,,',
    ].join('\r\n');
    const { ok, rows, skipped } = parseCsv(text);
    assert.ok(ok);
    assert.deepEqual(rows.map(r => r.hash), ['H1', 'H2']);
    assert.equal(skipped, 1);
});

test('a leading UTF-8 BOM is stripped before parsing', () => {
    const text = '﻿' + CSV_HEADER.join(',') + '\r\n'
        + new Date(Date.UTC(2026, 0, 1)).toISOString() + ',X,H1,AA,1,,-90,,,,,';
    const { ok, rows } = parseCsv(text);
    assert.ok(ok);
    assert.equal(rows.length, 1);
});

// ---- untrusted-input validation ---------------------------------------------

const HDR = CSV_HEADER.join(',');

test('parseCsv: rejects HTML/script in hash or repeater (XSS via shared CSV)', () => {
    const text = [
        HDR,
        '2024-01-01T00:00:00Z,Flood Advert,abcd,<svg onload=alert(1)>,1,,-90,,,,,',
        '2024-01-01T00:00:01Z,Flood Advert,"x"" onmouseover=""a",5E,1,,-90,,,,,',
        '2024-01-01T00:00:02Z,Flood Advert,abcd,5E,1,,-90,,,,,',
    ].join('\n');
    const r = parseCsv(text);
    assert.equal(r.rows.length, 1);
    assert.equal(r.rows[0].repeater, '5E');
    assert.equal(r.skipped, 2);
});

test('parseCsv: truncated/short rows are skipped, not passed on as undefined', () => {
    const text = [HDR, '2024-01-01T00:00:00Z,Flood Advert', '2024-01-01T00:00:01Z,Flood Advert,abcd,,1'].join('\n');
    const r = parseCsv(text);
    assert.equal(r.rows.length, 0);
    assert.equal(r.skipped, 2);
});

test('parseCsv: every identifier shape the app itself exports is accepted', () => {
    const rows = [
        ['abcdef0123456789', '5E'], ['abcd', '5E9F1234'], ['abcd', 'direct'], ['abcd', 'unknown'],
        ['DSC:7', 'a'.repeat(64)], ['TR:0000ABCD', '5E'], ['nbr-5E9F-1700000000', '5E9F'],
        ['unknown-3f2a1c9e-1b2c-4d5e-8f90-123456789abc', 'unknown'], ['SENTSNR', '5E/A1'],
    ];
    const text = [HDR, ...rows.map(([h, rep], i) => `2024-01-01T00:00:0${i}Z,T,${h},${rep},1,,-90,,,,,`)].join('\n');
    const r = parseCsv(text);
    assert.equal(r.skipped, 0);
    assert.equal(r.rows.length + r.sentRows.length, rows.length);
});

test('parseCsv: non-hex raw_hex is dropped; contacts with non-hex keys are ignored', () => {
    const text = [
        '# CONTACT,<img src=x>,Evil,1,2',
        '# CONTACT,5e9f1234,Good,50,14',
        HDR,
        '2024-01-01T00:00:00Z,T,abcd,5E,1,,-90,"<b>zz</b>",,,,',
    ].join('\n');
    const r = parseCsv(text);
    assert.deepEqual(r.contacts.map(c => c.name), ['Good']);
    assert.equal(r.rows[0].rawHex, '');
});

test("parseCsv: the debug simulator's synthetic raw_hex round-trips", () => {
    const text = [
        HDR,
        '2024-01-01T00:00:00Z,T,abcd,5E,1,,-90,debug-18f3a2b4c5d-9a8b7c6d5e,,,,',
        '2024-01-01T00:00:01Z,T,abce,5E,1,,-90,debug-<x>,,,,',
    ].join('\n');
    const r = parseCsv(text);
    assert.equal(r.rows[0].rawHex, 'debug-18f3a2b4c5d-9a8b7c6d5e');
    assert.equal(r.rows[1].rawHex, '');
});


test('parseCsv: two files put together: the contacts of both, nothing is malformed', () => {
    const file = (key, name, day) => buildCsv({ contacts: [{ pubKeyFullHex: key.repeat(32), name, lat: 50, lon: 14 }],
        observations: [{ time: Date.UTC(2026, 0, day), type: 'X', hash: 'H' + day, rawId: key, snr: 1, rssi: -90 }] });
    const r = parseCsv(file('5e', 'Hilltop', 1) + '\r\n' + file('a1', 'Tower', 2));
    assert.ok(r.ok);
    assert.equal(r.skipped, 0);
    assert.deepEqual(r.contacts.map(c => c.name), ['Hilltop', 'Tower']);
    assert.deepEqual(r.rows.map(x => x.hash), ['H1', 'H2']);
});

test('parseCsv: a date with dots has the day first', () => {
    const r = parseCsv([HDR, ...['5.1.2027 10:20:30', '05. 01. 2027 10:20', '25.12.2026', '2027-01-05T10:20:30', '13.13.2026'].map((t, i) => `${t},T,ab0${i},5E,1,,-90,,,,,`)].join('\n'));
    assert.deepEqual(r.rows.map(x => { const d = new Date(x.time); return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].join(); }),
        ['2027,1,5,10,20', '2027,1,5,10,20', '2026,12,25,0,0', '2027,1,5,10,20']);
    assert.equal(r.skipped, 1);   // there is no 13th month
});

test('parseCsv: an id that a spreadsheet has taken for a number gets its 0 back', () => {
    const ids = ['5', '0', '512', '05', '5E9', '5/A1', '5E/A1', 'direct', 'unknown'];
    const r = parseCsv([HDR, ...ids.map((id, i) => `2024-01-01T00:00:0${i}Z,T,abcd,${id},1,,-90,,,,,`)].join('\n'));
    assert.equal(r.skipped, 0);
    assert.deepEqual(r.rows.map(x => x.repeater), ['05', '00', '0512', '05', '05E9', '05/A1', '5E/A1', 'direct', 'unknown']);
});

test('parseCsv: old answers to "Discover nodes" (numbered anew in every session) of two files stay apart', () => {
    const file = day => parseCsv([HDR, `2024-0${day}-01T00:00:00Z,Repeater DSC,DSC:1,5E,1,,-90,,,,,`,
        `2024-0${day}-01T00:00:00Z,Repeater DSC,DSC:2,A1,1,,-90,,,,,`].join('\n')).rows.map(r => r.hash);
    assert.equal(new Set([...file(1), ...file(2)]).size, 4);
    assert.deepEqual(file(1), file(1), 'the same file again: the same rows');
    // as written since 1.3.2, and everything else, stays as it is
    const kept = parseCsv([HDR, '2024-01-01T00:00:00Z,T,DSC:mycbzt1c-1,5E,1,,-90,,,,,', '2024-01-01T00:00:00Z,T,TR:0000ABCD,5E,1,,-90,,,,,'].join('\n'));
    assert.deepEqual(kept.rows.map(r => r.hash), ['DSC:mycbzt1c-1', 'TR:0000ABCD']);
});

test('a reception that an older version has saved under its old name is the one in the file', () => {
    const time = Date.UTC(2024, 0, 1), [r] = parseCsv([HDR, '2024-01-01T00:00:00Z,Repeater DSC,DSC:12,5,1,,-90,,,,,'].join('\n')).rows;
    const inFile = receptionKey(r.hash, r.repeater, r.time);
    assert.notEqual(r.hash, 'DSC:12');
    assert.equal(receptionKey('DSC:12', '5', time), inFile);
    assert.ok(savedHashes(r.hash).has('DSC:12') && savedHashes(r.hash).has(r.hash));
    for (const other of [['DSC:13', '5', time], ['DSC:12', '6', time], ['DSC:12', '5', time + 1]]) assert.notEqual(receptionKey(...other), inFile);
    assert.deepEqual([...savedHashes('ABCD')], ['ABCD']);
});

test('parseCsv: trace hop SNRs round-trip; files without hop_snr still import', () => {
    const csv = buildCsv({ observations: [
        { time: Date.UTC(2024, 0, 1), type: 'Trace', hash: 'TR:0000ABCD', rawId: '5E', snr: -2.5, hopSnr: [7, 6.25, -2.5] },
    ] });
    const r = parseCsv(csv);
    assert.deepEqual(r.rows[0].hopSnr, [7, 6.25, -2.5]);
    const old = parseCsv([HDR, '2024-01-01T00:00:00Z,T,abcd,5E,1,,-90,,,,,'].join('\n'));
    assert.equal(old.rows.length, 1);
    assert.equal(old.rows[0].hopSnr, null);
});

test('parseCsv: trailing spaces in the last field survive', () => {
    const r = parseCsv([HDR, '2024-01-01T00:00:00Z,T,abcd,5E,1,,-90,,,,hi,Bob  '].join('\n'));
    assert.equal(r.rows[0].csvSender, 'Bob  ');
});

test('parseCsv: off-the-globe coordinates become "no position"', () => {
    const r = parseCsv([HDR,
        '2024-01-01T00:00:00Z,T,abcd,5E,1,,-90,,1e9,14,,',
        '2024-01-01T00:00:01Z,T,abce,5E,1,,-90,,50.1,Infinity,,',
        '2024-01-01T00:00:02Z,T,abcf,5E,1,,-90,,50.1,14.4,,',
    ].join('\n'));
    assert.deepEqual(r.rows.map(x => [x.lat, x.lon]), [[null, null], [null, null], [50.1, 14.4]]);
});

test('parseCsv: contact keys are lower-cased and bad contact coords zeroed', () => {
    const r = parseCsv(['# CONTACT,5E9F12AB,Hill,95,14', HDR].join('\n'));
    assert.equal(r.contacts[0].pubKeyFullHex, '5e9f12ab');
    assert.deepEqual([r.contacts[0].lat, r.contacts[0].lon], [0, 0]);
});

test('parseCsv: a hop_snr list with an empty entry is ignored, not read as 0', () => {
    const r = parseCsv([HDR, '2024-01-01T00:00:00Z,Trace,TR:00000001,5E,1,,,,,,,,1;;2'].join('\n'));
    assert.equal(r.rows[0].hopSnr, null);
});
