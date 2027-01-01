// Finding radios in the local network, so that nobody has to look up an IP
// address. Only the Android app can do it: native code sends the question to
// everybody in the network and passes on what comes back (NetworkQuery.kt); what
// the answers say is worked out here.
//
// It is multicast DNS (RFC 6762) with service discovery (RFC 6763). MeshCore
// firmware v1.19.0+ takes part in it as "_meshcore._tcp", but only on the Heltec
// V4 with an OLED display.
// The question goes out from an ordinary port, not from 5353: then a radio
// answers us directly, and puts everything into one packet. That is all we need.
//
// No DOM here — unit-tested in test/radio-finder.test.js.

const SERVICE = '_meshcore._tcp.local';
const A = 1, PTR = 12, TXT = 16, SRV = 33;   // kinds of records

// "Who offers _meshcore._tcp?"
export const RADIO_QUESTION = Uint8Array.of(
    0, 0,  0, 0,  0, 1,  0, 0,  0, 0,  0, 0,   // header: one question
    ...SERVICE.split('.').flatMap(part => [part.length, ...new TextEncoder().encode(part)]), 0,
    0, PTR,  0, 1);

// The radios an answer tells about. `from` is the address it has come from.
//   service   what the radio is called in the network; stays the same when its
//             address changes (until the node is renamed)
//   name      the name of the node, as the user knows it
//   firmware  e.g. "v1.19.0-abc1234", or ''
export function radiosIn(packet, from) {
    try { return read(packet, from); }
    catch (_) { return []; }   // cut short, or no DNS at all
}

function read(packet, from) {
    const data = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const text = (start, end) => new TextDecoder().decode(packet.subarray(start, end));
    let at = 12;

    // A name is a list of parts, and may go on somewhere else in the packet.
    const readName = () => {
        const parts = [];
        let end = null;
        for (let i = at, jumps = 0; ;) {
            const n = data.getUint8(i);
            if (n >= 0xc0) {
                if (++jumps > 20) throw new Error('a name that never ends');
                end ??= i + 2;
                i = data.getUint16(i) & 0x3fff;
                continue;
            }
            i += 1 + n;
            if (!n) { at = end ?? i; return parts.join('.'); }
            parts.push(text(i - n, i));
        }
    };

    const questions = data.getUint16(4);
    const records = data.getUint16(6) + data.getUint16(8) + data.getUint16(10);
    for (let i = 0; i < questions; i++) { readName(); at += 4; }

    const offers = [], notes = new Map(), addresses = new Map();
    for (let i = 0; i < records; i++) {
        const owner = readName(), kind = data.getUint16(at), length = data.getUint16(at + 8);
        const start = at += 10, end = start + length;
        if (end > packet.length) throw new Error('cut short');
        if (kind === SRV) {
            at += 6;
            offers.push({ owner, port: data.getUint16(start + 4), host: readName() });
        } else if (kind === TXT) {
            const pairs = new Map();
            for (let p = start; p < end; p += 1 + packet[p]) {
                const [key, ...value] = text(p + 1, Math.min(end, p + 1 + packet[p])).split('=');
                pairs.set(key.toLowerCase(), value.join('='));
            }
            notes.set(owner.toLowerCase(), pairs);
        } else if (kind === A && length === 4) {
            addresses.set(owner.toLowerCase(), packet.subarray(start, end).join('.'));
        }
        at = end;
    }

    return offers.filter(o => o.owner.toLowerCase().endsWith('.' + SERVICE)).map(o => {
        const service = o.owner.slice(0, -SERVICE.length - 1), about = notes.get(o.owner.toLowerCase());
        return {
            service,
            name: about?.get('node-name')?.trim() || service.replace(/^meshcore_/, '') || 'MeshCore',
            host: addresses.get(o.host.toLowerCase()) ?? from,
            port: o.port,
            firmware: about?.get('firmware-version') ?? '',
        };
    });
}
