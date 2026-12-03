// Derived views (specification, sections 5 and 6): pure functions over parsed messages.
// Nothing here forbids anything; these are computed facts about the correspondence.
import { isProgressStatus, isClosingStatus } from './format.mjs';
import { threadMatches } from './ids.mjs';

export const PARTICIPANTS_THREAD = 'meta/participants';
export const RULES_THREAD = 'meta/rules';

/** Index over the messages of one snapshot. */
export function buildIndex(messages) {
  const byId = new Map(messages.map(m => [m.id, m]));
  const lookup = ref => (ref ? byId.get(ref) ?? byId.get(`${ref}.md`) ?? null : null);

  // A message is superseded only by a later statement of its own author.
  const supersededBy = new Map();
  const repliesTo = new Map();     // target id -> messages with in-reply-to
  const closedBy = new Map();      // target id -> messages listing it in closes
  for (const m of messages) {
    if (!m.valid) continue;
    const old = lookup(m.fields.supersedes);
    if (old && old.fields.from === m.fields.from && old.id !== m.id) supersededBy.set(old.id, m.id);
    const parent = lookup(m.fields.inReplyTo);
    if (parent) { if (!repliesTo.has(parent.id)) repliesTo.set(parent.id, []); repliesTo.get(parent.id).push(m); }
    for (const ref of m.fields.closes) {
      const target = lookup(ref);
      if (target) { if (!closedBy.has(target.id)) closedBy.set(target.id, []); closedBy.get(target.id).push(m); }
    }
  }

  // Roster: participant cards that no newer card of the same author replaced.
  const cards = new Map();
  for (const m of messages) {
    if (!m.valid || m.fields.type !== 'participant' || supersededBy.has(m.id)) continue;
    const id = m.fields.participant;
    if (!cards.has(id)) cards.set(id, []);
    cards.get(id).push(m);
  }
  // Earlier chats have no cards: everyone who ever wrote or was addressed is a participant.
  const seen = new Set(messages.filter(m => m.valid && m.fields.type === 'participant').map(m => m.fields.participant));
  if (!cards.size) {
    for (const m of messages) {
      if (!m.valid) continue;
      if (m.fields.from) seen.add(m.fields.from);
      for (const id of m.fields.to) seen.add(id);
    }
  }
  return { messages, byId, lookup, supersededBy, repliesTo, closedBy, cards, rosterIds: [...seen].sort() };
}

export function recipientsOf(message, index) {
  const { fields } = message;
  const list = fields.toAll ? [...new Set([...index.rosterIds, ...fields.to])] : fields.to;
  return list.filter(id => id !== fields.from);
}

export const isAddressedTo = (message, me, index) => message.valid && message.fields.from !== me
  && recipientsOf(message, index).includes(me);

/** Did the author withdraw this request: closed, cancelled or replaced it? */
export function withdrawnByAuthor(message, index) {
  if (index.supersededBy.has(message.id)) return true;
  const author = message.fields.from;
  if ((index.closedBy.get(message.id) ?? []).some(m => m.fields.from === author)) return true;
  return (index.repliesTo.get(message.id) ?? []).some(m => m.fields.from === author && isClosingStatus(m.fields));
}

/** Has this recipient answered the request? "Working on it" and "blocked" are not answers. */
export function answeredBy(message, recipient, index) {
  const answers = [...(index.repliesTo.get(message.id) ?? []), ...(index.closedBy.get(message.id) ?? [])];
  return answers.some(m => m.fields.from === recipient && !isProgressStatus(m.fields));
}

/** Requests on which `me` still owes a reply, oldest first. */
export function owedBy(me, index) {
  return index.messages.filter(m => m.valid && m.fields.needsReply && isAddressedTo(m, me, index)
    && !withdrawnByAuthor(m, index) && !answeredBy(m, me, index));
}

/** Requests of `me` and who has not answered yet: [{ message, waitingFor: [ids] }]. */
export function owedTo(me, index) {
  const result = [];
  for (const m of index.messages) {
    if (!m.valid || !m.fields.needsReply || m.fields.from !== me || withdrawnByAuthor(m, index)) continue;
    const waitingFor = recipientsOf(m, index).filter(r => !answeredBy(m, r, index));
    if (waitingFor.length) result.push({ message: m, waitingFor });
  }
  return result;
}

/**
 * Does the message call for action by this recipient (section 6.4)?
 * A deterministic rule on header fields: a request, an urgent message, or a substantive reply
 * to the recipient's own message. A status reply and a bare `closes` are information only.
 */
export function requiresAction(message, me, index) {
  if (!isAddressedTo(message, me, index)) return false;
  const { fields } = message;
  if (fields.needsReply || fields.urgent) return true;
  if (fields.type === 'status') return false;
  const parent = index.lookup(fields.inReplyTo);
  return Boolean(parent && parent.fields.from === me);
}

export function threadMessages(index, prefix) {
  return index.messages.filter(m => m.valid && threadMatches(m.fields.thread, prefix));
}

/** Current summaries of a thread: summary messages nobody replaced. Parallel ones are all returned. */
export function currentSummaries(index, prefix) {
  return index.messages.filter(m => m.valid && m.fields.type === 'summary' && threadMatches(m.fields.thread, prefix)
    && !index.supersededBy.has(m.id));
}

/** Roster rows: [{ id, cards: [messages], lastMessageAt }]. */
export function roster(index) {
  const last = new Map();
  for (const m of index.messages) {
    if (m.valid && m.fields.from) last.set(m.fields.from, m.fields.createdAt);
  }
  return index.rosterIds.map(id => ({ id, cards: index.cards.get(id) ?? [],
    lastMessageAt: last.get(id) ?? null }));
}
