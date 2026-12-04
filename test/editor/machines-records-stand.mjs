// A stand for RecordSync without Git and without Telegram: one chat whose bridge calls behave like the core
// (positions, chain hashes, duplicates and gaps), a fake clock, and a log of every frame handed to the carrier.
// Rows are kept as the service keeps them; `persisted()` is what its JSON file would hold after the last save.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRecordSync } from '../../src/editor/machines/records.mjs';
import { encodeFrame, decodeFrame, peekFrame, toText, encodeRecord, decodeRecord } from '../../src/editor/machines/wire.mjs';
import { initialHash, nextHash } from '../../src/core/bridge.mjs';
import { buildMessage, localTimestamp } from '../../src/core/format.mjs';
import { makeId } from '../../src/core/ids.mjs';

export const ME = randomUUID(), PEER = randomUUID(), PAIR = randomUUID(), CONV = randomUUID();
const KEY = Buffer.alloc(32, 9);
const hex = bytes => createHash('sha256').update(bytes).digest('hex');
let stamp = Date.parse('2026-12-04T09:00:00Z');

/** A record as bridgeExport returns it: exact bytes, attachments, position and chain hash. */
export function makeRecord({ conversationId = CONV, origin = ME, author = 'win-a', to = author === 'win-a' ? ['mac-b'] : ['win-a'], seq, previous, big = false }) {
  stamp += 1000;
  const id = makeId({ from: author, slug: `r${seq}`, now: new Date(stamp) });
  const attachments = big ? [{ name: 'big.bin', bytes: Buffer.alloc(6000, seq) }] : [];
  const fields = { createdAt: localTimestamp(new Date(stamp)), from: author, to, thread: 'work', type: 'note', needsReply: false,
    attachments: attachments.map(a => ({ name: a.name, sha256: hex(a.bytes) })) };
  const bytes = Buffer.from(buildMessage(fields, `запись ${seq}`));
  const recordHash = hex(bytes);
  return { conversationId, origin, seq, id, bytes, recordHash, chainHash: nextHash(previous, id, recordHash), attachments };
}

/** The chat's side of the bridge, as the core answers it. */
export function fakeChat(dir) {
  const own = [], calls = [], imported = [], registered = [], acked = [];
  const received = { seq: 0, chainHash: initialHash(CONV, PEER) };
  let signal = 0, failAck = null;
  const head = () => own.at(-1)?.chainHash ?? initialHash(CONV, ME);
  const link = {
    signalFile: path.join(dir, 'signal'),
    signal: () => String(signal),
    async call(method, args = {}) {
      calls.push(method);
      switch (method) {
        case 'bridgeHead': return { conversationId: CONV, origin: ME, seq: own.length, chainHash: head(),
          registrations: [{ installationId: ME, participantId: 'win-a', revision: 1 }] };
        case 'bridgeExport': return own.slice(args.after, args.after + (args.limit ?? 20)).map(record => ({ ...record }));
        case 'bridgeAck': {
          const expected = args.throughSeq === 0 ? initialHash(CONV, ME) : own[args.throughSeq - 1]?.chainHash;
          if (failAck || !expected || expected !== args.chainHash) throw Object.assign(new Error('Неверное подтверждение истории'), { kind: 'bridge-conflict' });
          acked.push(args.throughSeq); return true;
        }
        case 'bridgeReceived': return { ...received };
        case 'bridgeRegister': registered.push(args); return true;
        case 'bridgeImport': {
          const record = args.record;
          if (record.seq <= received.seq) return { ...received, duplicate: true };
          if (record.seq !== received.seq + 1) return { ...received, missing: received.seq + 1 };
          received.seq = record.seq; received.chainHash = nextHash(received.chainHash, record.id, record.recordHash);
          imported.push(record.id);
          return { ...received };
        }
        default: throw new Error(`unexpected bridge call ${method}`);
      }
    },
  };
  return {
    link, own, calls, imported, registered, acked, received,
    add(options = {}) { const record = makeRecord({ seq: own.length + 1, previous: head(), ...options }); own.push(record); signal += 1; return record; },
    breakAcks() { failAck = true; },
    count: method => calls.filter(name => name === method).length,
  };
}

/** One linked chat, a sync over it, a clock, and the frames the carrier was asked to send. */
export function stand(t, { rows = null, chat = null, dir = null } = {}) {
  const home = dir ?? mkdtempSync(path.join(process.env.ACHAT_TEST_TMP ?? os.tmpdir(), 'machines-records-'));
  if (!dir) t.after(() => rmSync(home, { recursive: true, force: true }));
  const c = chat ?? fakeChat(home);
  const links = rows ?? [{ chatId: 'c1', pairId: PAIR, conversationId: CONV, remoteChatId: 'r1', state: 'active' }];
  let clock = Date.parse('2026-12-04T12:00:00Z'), saved = JSON.stringify(links), fails = { n: 0, type: null };
  const sent = [], changed = [];
  const peerState = { state: 'ready', scopes: ['conversations', 'capabilities', 'link'] };
  const registry = { getPeer: () => ({ ...peerState, peer: { installationId: PEER } }), identity: () => ({ installationId: ME }) };
  async function seal(pairId, kind, body, packetId = randomUUID()) {
    return { packetId, frame: encodeFrame({ kind, pairId, from: ME, to: PEER, packetId }, body, KEY) };
  }
  async function send(pairId, kind, data) {
    if (fails.n > 0 && (!fails.type || fails.type === (kind ?? 'record'))) {
      fails.n -= 1; throw Object.assign(new Error('Telegram недоступен (sendMessage): нет соединения'), { kind: 'network' });
    }
    if (kind) { sent.push({ type: kind, data: structuredClone(data) }); return; }
    const header = peekFrame(data), { seq } = decodeRecord(decodeFrame(data, KEY).body);
    sent.push({ type: 'record', seq, packetId: header.packetId, via: toText(data) ? 'text' : 'document' });
  }
  const sync = createRecordSync({ links: () => links, registry, open: async () => c.link, save: () => { saved = JSON.stringify(links); }, send, seal,
    changed: id => changed.push(id ?? null), now: () => clock });
  t.after(() => sync.close());
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setTimeout(resolve, 10)); };
  return {
    sync, chat: c, links, row: links[0], sent, changed, peerState, home,
    advance: ms => { clock += ms; },
    now: () => clock,
    persisted: () => JSON.parse(saved),
    /** The next `n` sends fail as a lost connection; with `type` only frames of that type ('record' for a record). */
    failSends: (n, type = null) => { fails = { n, type }; },
    settle,
    /** Let the timer of the sync fire now, as its 2-second interval would. */
    async tick() { sync.schedule(PAIR); await settle(); },
    types: () => sent.map(item => item.type),
    records: () => sent.filter(item => item.type === 'record'),
    /** The control body a peer would send, already opened. */
    ack: (throughSeq, extra = {}) => ({ conversationId: CONV, origin: ME, throughSeq, chainHash: throughSeq ? c.own[throughSeq - 1].chainHash : initialHash(CONV, ME), ...extra }),
    record: options => encodeRecord(makeRecord({ origin: PEER, author: 'mac-b', ...options })),
  };
}

export const peerRecord = (seq, previous) => makeRecord({ origin: PEER, author: 'mac-b', seq, previous });
export { initialHash, nextHash, encodeRecord };
