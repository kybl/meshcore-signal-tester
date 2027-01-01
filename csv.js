// CSV serialisation and parsing for capture import/export.
//
// These are pure functions: they convert between CSV text and plain data
// structures, with no dependency on app state, the DOM or storage. The app
// gathers the data to export (from RAM or disk) and applies parsed rows back
// into its own state; this module only owns the on-the-wire CSV format, so the
// format lives in one place and can be unit-tested in isolation.

// Column order of the data section. Kept stable so old exports re-import.
export const CSV_HEADER = [
    'time', 'type', 'hash', 'repeater', 'snr', 'uplink_snr',
    'rssi', 'raw_hex', 'lat', 'lon', 'text', 'sender',
    // Added in 1.3.3 (appended, so older versions — which look columns up by
    // name — still read the file): a trace's per-hop SNRs, ';'-separated.
    'hop_snr',
];

// Accepted shapes of imported identifiers — exactly what the app writes:
//  hash: hex packet hash, or a synthetic one (DSC:…, TR:…, nbr-…, unknown-<uuid>,
//        SENTSNR for sent-SNR rows)
//  repeater: hex id / public key, 'direct' or 'unknown', or a collision label
//        of hex ids joined by '/' (sent-SNR rows exported from RAM carry the
//        resolved column)
const HASH_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const REPEATER_RE = /^(?:[0-9A-Fa-f]{1,64}(?:\/[0-9A-Fa-f]{1,64})*|direct|unknown)$/;
const HEX_KEY_RE = /^[0-9A-Fa-f]{2,64}$/;
// raw_hex: packet bytes as hex, or the debug simulator's synthetic
// 'debug-<hex time>-<hex random>' marker (exported as-is, so it round-trips).
const HEX_RE = /^(?:[0-9A-Fa-f]*|debug-[0-9a-f-]{1,64})$/;

// Quote a field only when it contains a delimiter, quote or newline (RFC 4180).
export function escapeCsvValue(v) {
    if (v == null || v === '') return '';
    const s = String(v);
    return (s.includes(',') || s.includes('"') || s.includes('\n') || s.includes('\r'))
        ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// Split CSV text into records on newlines, but NOT on a newline inside a quoted
// field (RFC 4180 allows them, and buildCsv emits them for multi-line message
// text). A naive text.split(/\r?\n/) would tear such a record apart and lose
// the row. Quote state toggles on every '"' — an escaped '""' toggles twice
// (net no change), and no newline ever sits between those two quotes.
export function splitCsvRecords(text) {
    const records = [];
    let cur = '', inQ = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '"') { inQ = !inQ; cur += ch; continue; }
        if (!inQ && (ch === '\n' || ch === '\r')) {
            if (ch === '\r' && text[i + 1] === '\n') i++;   // treat \r\n as one break
            records.push(cur); cur = '';
            continue;
        }
        cur += ch;
    }
    records.push(cur);
    return records;
}

// Split one CSV line into fields, honouring quotes and escaped ("") quotes.
export function parseCsvLine(line) {
    const cols = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) {
            if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
            else if (ch === '"') inQ = false;
            else cur += ch;
        } else {
            if (ch === '"') inQ = true;
            else if (ch === ',') { cols.push(cur); cur = ''; }
            else cur += ch;
        }
    }
    cols.push(cur);
    return cols;
}

// Build the full CSV text for an export.
//   contacts:     [{ pubKeyFullHex, name, lat, lon }]      → '# CONTACT,' comment lines
//   observations: [{ time, type, hash, rawId, snr, remoteSnr, rssi, rawHex, lat, lon, text, sender, hopSnr? }]
//   sentRows:     [{ time, col, snr, lat, lon, label }]    → SentSNR history rows
// Numeric/date formatting (ISO time, 2-dp SNR) lives here so callers pass raw
// values. Rows are emitted in the order given.
export function buildCsv({ contacts = [], observations = [], sentRows = [] } = {}) {
    const esc = escapeCsvValue;
    const lines = [];

    for (const c of contacts) {
        lines.push('# CONTACT,' + [c.pubKeyFullHex, c.name || '', c.lat ?? 0, c.lon ?? 0].map(esc).join(','));
    }
    lines.push(CSV_HEADER.join(','));

    for (const o of observations) {
        lines.push([
            new Date(o.time).toISOString(),
            o.type || '',
            o.hash,
            o.rawId || '',
            o.snr?.toFixed(2) ?? '',
            o.remoteSnr?.toFixed(2) ?? '',
            o.rssi ?? '',
            o.rawHex || '',
            o.lat ?? '',
            o.lon ?? '',
            o.text || '',
            o.sender || '',
            Array.isArray(o.hopSnr) ? o.hopSnr.map(v => +(+v).toFixed(2)).join(';') : '',
        ].map(esc).join(','));
    }

    for (const p of sentRows) {
        lines.push([
            new Date(p.time).toISOString(),
            'SentSNR',
            'SENTSNR',
            p.col || '',
            '',
            p.snr?.toFixed(2) ?? '',
            '',
            '',
            p.lat ?? '',
            p.lon ?? '',
            p.label || '',
            '',
            '',
        ].map(esc).join(','));
    }

    return lines.join('\r\n');
}

// An id has whole bytes: a spreadsheet makes 5 of "05".
const wholeBytes = ids => ids?.split('/').map(id => (/^[0-9A-Fa-f]+$/.test(id) && id.length % 2 ? '0' + id : id)).join('/');
// Older versions numbered the answers to "Discover nodes" from DSC:1 in every
// session, so those of two files would end up in the same rows.
const uniqueHash = (hash, time) => (/^DSC:\d+$/.test(hash) ? `DSC:${time.toString(36)}-${hash.slice(4)}` : hash);

// The same for a reception in a file and the one saved already, which may be from
// a version that didn't correct these two.
export const receptionKey = (hash, rawId, time) => `${uniqueHash(hash, time)}|${wholeBytes(rawId)}|${time}`;
// The hashes that a packet with this one (from a file) may have been saved under.
export const savedHashes = hash => new Set([hash, hash.replace(/^DSC:\w+-(?=\d+$)/, 'DSC:')]);

// Parse CSV export text into structured data. Returns:
//   { ok, error, contacts, rows, sentRows }
// where rows/sentRows carry the same field shape the importer expects. On a
// recognised-but-unparseable header `ok` is false and `error` describes why;
// the caller owns user-facing messaging and applying the data.
export function parseCsv(text) {
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    // Quote-aware record split so a newline inside a quoted field doesn't tear
    // the row apart (parseCsvLine then handles the field-level quoting).
    const lines = splitCsvRecords(text);
    if (lines.length < 2) return { ok: false, error: 'empty', contacts: [], rows: [], sentRows: [] };

    // Embedded contact metadata precedes the real header as '# CONTACT,' lines.
    // (Where files have been put together, more of them follow further down.)
    const contacts = [], records = [];
    for (const record of lines) {
        const line = record.trim();
        if (!line) continue;
        // Not trimmed: that would eat trailing spaces of the last (sender) field.
        if (!line.startsWith('# CONTACT,')) { records.push(record); continue; }
        const [pubKeyFullHex, name, latStr, lonStr] = parseCsvLine(line.slice('# CONTACT,'.length));
        if (pubKeyFullHex && HEX_KEY_RE.test(pubKeyFullHex)) {
            const lat = parseFloat(latStr) || 0, lon = parseFloat(lonStr) || 0;
            const onGlobe = Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
            contacts.push({
                // The app keys contacts by lower-case hex (prefix lookups
                // lower-case the prefix) — normalise a hand-made file.
                pubKeyFullHex: pubKeyFullHex.toLowerCase(),
                name: name || null,
                lat: onGlobe ? lat : 0,
                lon: onGlobe ? lon : 0,
            });
        }
    }

    const header = parseCsvLine(records.shift() ?? '');
    const idx = name => header.indexOf(name);
    const iTime = idx('time'), iType = idx('type'), iHash = idx('hash');
    const iRep = idx('repeater'), iRssi = idx('rssi'), iSnr = idx('snr');
    const iUplinkSnr = idx('uplink_snr');
    const iHex = idx('raw_hex'), iLat = idx('lat'), iLon = idx('lon');
    const iTxt = idx('text'), iSnd = idx('sender'), iHop = idx('hop_snr');

    if (iTime < 0 || iHash < 0 || iRep < 0) {
        return { ok: false, error: 'format', contacts, rows: [], sentRows: [] };
    }

    const all = [];
    let skipped = 0;
    for (const line of records) {
        const c = parseCsvLine(line);
        // "5.1.2027 10:20" has the day first, the browser would take it for the month.
        const time = new Date(c[iTime]?.replace(/^\s*(\d{1,2})\. ?(\d{1,2})\. ?(\d{4})(?!\d)/, '$3/$2/$1')).getTime();
        if (isNaN(time)) {
            if (c[iTime] !== 'time') skipped++;   // (or the header again: files put together)
            continue;
        }
        // A CSV is untrusted input (shared files): hash and repeater become DOM
        // ids, data-* attributes and column keys, so anything outside the shapes
        // the app itself produces is rejected here rather than escaped at every
        // render site. This also drops truncated rows (missing cells), which
        // used to throw deep inside column resolution and wedge the import.
        const hash = c[iHash], repeater = wholeBytes(c[iRep]);
        if (!hash || !HASH_RE.test(hash) || !repeater || !REPEATER_RE.test(repeater)) {
            skipped++;
            continue;
        }
        // Numeric cells: empty or unparsable = null, and 0 is a real value.
        // (The old `parseInt(..) || -100` / `parseFloat(..) || 0` fallbacks
        // turned an empty RSSI — legitimate for repeater-neighbour and Trace
        // rows, which have no RSSI — into a fake −100 dBm on every
        // export→import round trip.)
        const num = (i, parse) => {
            if (i < 0 || c[i] == null || c[i] === '') return null;
            const v = parse(c[i]);
            return isNaN(v) ? null : v;
        };
        const lat = num(iLat, parseFloat), lon = num(iLon, parseFloat);
        const validLat = lat != null && lon != null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
        const hopParts = iHop >= 0 && c[iHop] ? c[iHop].split(';') : null;
        const hop = hopParts && hopParts.every(x => x.trim() !== '') ? hopParts.map(Number) : null;
        all.push({
            time,
            type:      iType >= 0 ? (c[iType] ?? '') : '',
            hash:      uniqueHash(hash, time),
            repeater,
            rssi:      num(iRssi, s => parseInt(s, 10)),
            snr:       num(iSnr, parseFloat),
            rawHex:    iHex >= 0 && HEX_RE.test(c[iHex] ?? '') ? c[iHex] : '',
            // Off-the-globe coordinates (a typo, 1e9, Infinity) would blow up
            // the map's extent — treat them as "no position".
            lat:       validLat ? lat : null,
            lon:       validLat ? lon : null,
            // Code-side this value is remoteSnr everywhere; only the CSV
            // column keeps the historical name uplink_snr (format stability).
            remoteSnr: num(iUplinkSnr, parseFloat),
            csvText:   iTxt >= 0 ? (c[iTxt] ?? '') : '',
            csvSender: iSnd >= 0 ? (c[iSnd] ?? '') : '',
            hopSnr:    hop && hop.length && hop.every(Number.isFinite) ? hop : null,
        });
    }

    return {
        ok: true,
        error: null,
        skipped,
        contacts,
        rows: all.filter(r => r.type !== 'SentSNR'),
        sentRows: all.filter(r => r.type === 'SentSNR'),
    };
}
