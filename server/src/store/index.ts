import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { DocumentReference, DocumentSnapshot, Firestore, QuerySnapshot, Transaction } from '@google-cloud/firestore';
import { isValidCard, isValidEntry, isValidState } from 'daily-karte';
import type { Card, Entry } from 'daily-karte';
import { dailyEntryLimit, ServiceError } from '../contracts.ts';
import type { Day, Journal, Receipt, Seed, Write } from '../contracts.ts';
import { summaryFor } from '../domain/index.ts';

type SavedReceipt = Receipt & { fingerprint: string };

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) && !/^__.*__$/.test(id);
}

function checkedId(id: string): string {
  if (!validId(id)) throw new ServiceError('INVALID_INPUT');
  return id;
}

function checkDay({ from, until }: Day) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from >= until) {
    throw new ServiceError('INVALID_INPUT');
  }
}

function inDay(entry: Pick<Entry, 'end'>, day: Day) {
  return entry.end >= day.from && entry.end < day.until;
}

function checkSize(count: number) {
  if (count > dailyEntryLimit) throw new ServiceError('LIMIT_EXCEEDED');
}

function request(write: Write): Write {
  checkedId(write.uid);
  checkedId(write.operationId);
  checkedId(write.cardId);
  checkDay(write.day);
  if (typeof write.fingerprint !== 'string' || !write.fingerprint) throw new ServiceError('INVALID_INPUT');
  // A normalized request can contain a note. Only its digest belongs in the receipt.
  const fingerprint = createHash('sha256').update(write.fingerprint).digest('hex');
  return { ...write, day: { ...write.day }, fingerprint };
}

function replay(saved: Record<string, unknown>, write: Write): Receipt {
  if (!validId(saved.entryId) || typeof saved.merged !== 'boolean' || typeof saved.fingerprint !== 'string') {
    throw new ServiceError('UNAVAILABLE');
  }
  if (saved.fingerprint !== write.fingerprint) throw new ServiceError('CONFLICT');
  return { entryId: saved.entryId, merged: saved.merged };
}

function prepare(write: Write, card: Card, entries: Entry[]) {
  // Keep the original snapshot intact even if the caller edits its arguments in place.
  const { entry, before } = write.prepare({ ...card }, entries.map(value => ({ ...value })));
  if (!isValidEntry(entry) || entry.cardId !== card.id || !inDay(entry, write.day) || !Array.isArray(before)) {
    throw new ServiceError('INVALID_INPUT');
  }
  checkSize(before.length);
  const current = new Map(entries.map(value => [value.id, value]));
  const replaced = new Set<string>();
  for (const previous of before) {
    if (!isValidEntry(previous) || previous.cardId !== card.id || replaced.has(previous.id)
      || !isDeepStrictEqual(previous, current.get(previous.id))) {
      throw new ServiceError('CONFLICT');
    }
    replaced.add(previous.id);
  }
  if (current.has(entry.id) && !replaced.has(entry.id)) throw new ServiceError('CONFLICT');
  checkSize(entries.length - replaced.size + 1);
  const overwrite = replaced.delete(entry.id);
  const receipt = { entryId: entry.id, merged: replaced.size > 0 };
  return { entry: { ...entry }, remove: replaced, overwrite, receipt };
}

type Account = { cards: Card[]; entries: Map<string, Entry>; receipts: Map<string, SavedReceipt> };

function memoryDay(account: Account | undefined, day: Day): Entry[] {
  checkDay(day);
  const entries: Entry[] = [];
  if (account) {
    for (const entry of account.entries.values()) {
      if (!inDay(entry, day)) continue;
      entries.push(entry);
      checkSize(entries.length);
    }
  }
  return entries.sort((a, b) => a.end - b.end || (a.id < b.id ? -1 : 1));
}

export class MemoryJournal implements Journal {
  readonly #accounts = new Map<string, Account>();

  constructor(seed: Record<string, Seed>) {
    for (const [uid, data] of Object.entries(seed)) {
      if (!isValidState(data)) throw new ServiceError('INVALID_INPUT');
      this.#accounts.set(checkedId(uid), {
        cards: data.cards.map(card => ({ ...card })),
        entries: new Map(data.entries.map(entry => [entry.id, { ...entry }])),
        receipts: new Map(),
      });
    }
  }

  async cards(uid: string): Promise<Card[]> {
    return this.#accounts.get(checkedId(uid))?.cards.map(card => ({ ...card })) ?? [];
  }

  async entries(uid: string, day: Day): Promise<Entry[]> {
    return memoryDay(this.#accounts.get(checkedId(uid)), day).map(entry => ({ ...entry }));
  }

  async summary(uid: string, day: Day) {
    return summaryFor(day, memoryDay(this.#accounts.get(checkedId(uid)), day));
  }

  async record(input: Write): Promise<Receipt> {
    // All checks and the commit run synchronously, with no yield between them.
    const write = request(input);
    const account = this.#accounts.get(write.uid);
    const saved = account?.receipts.get(write.operationId);
    if (saved) return replay(saved, write);
    const card = account?.cards.find(value => value.id === write.cardId);
    if (!account || !card) throw new ServiceError('NOT_FOUND');
    const { entry, remove, overwrite, receipt } = prepare(write, card, memoryDay(account, write.day));
    if (!overwrite && account.entries.has(entry.id)) throw new ServiceError('CONFLICT');
    for (const id of remove) account.entries.delete(id);
    account.entries.set(entry.id, entry);
    account.receipts.set(write.operationId, { ...receipt, fingerprint: write.fingerprint });
    return receipt;
  }
}

function readCard(snapshot: DocumentSnapshot): Card {
  const card = snapshot.data();
  if (!card) throw new ServiceError('NOT_FOUND');
  if (!isValidCard(card) || card.id !== snapshot.id) throw new ServiceError('UNAVAILABLE');
  return card;
}

function dayRange(account: DocumentReference, day: Day) {
  checkDay(day);
  return account.collection('entries').where('end', '>=', day.from).where('end', '<', day.until);
}

function dayQuery(account: DocumentReference, day: Day) {
  return dayRange(account, day).orderBy('end').limit(dailyEntryLimit + 1);
}

function readEntries(snapshot: QuerySnapshot): Entry[] {
  checkSize(snapshot.size);
  return snapshot.docs.map(doc => {
    const entry = doc.data();
    if (!isValidEntry(entry) || entry.id !== doc.id) throw new ServiceError('UNAVAILABLE');
    return entry;
  });
}

function storageError(error: unknown): never {
  if (error instanceof ServiceError) throw error;
  throw new ServiceError('UNAVAILABLE');
}

export class FirestoreJournal implements Journal {
  readonly #db: Firestore;
  readonly #requireLink: boolean;

  constructor(db: Firestore, { requireLink = false } = {}) {
    this.#db = db;
    this.#requireLink = requireLink;
  }

  #account(uid: string) {
    return this.#db.collection('users').doc(checkedId(uid));
  }

  async cards(uid: string): Promise<Card[]> {
    const snapshot = await this.#account(uid).collection('cards').limit(401).get().catch(storageError);
    if (snapshot.size > 400) throw new ServiceError('LIMIT_EXCEEDED');
    return snapshot.docs.map(readCard);
  }

  async entries(uid: string, day: Day): Promise<Entry[]> {
    return readEntries(await dayQuery(this.#account(uid), day).get().catch(storageError));
  }

  async summary(uid: string, day: Day) {
    const query = dayQuery(this.#account(uid), day);
    const { AggregateField } = await import('@google-cloud/firestore');
    const snapshot = await query.aggregate({
      count: AggregateField.count(),
      totalMinutes: AggregateField.sum('duration'),
    }).get().catch(storageError);
    const { count, totalMinutes } = snapshot.data();
    checkSize(count);
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(totalMinutes)
        || totalMinutes < 0 || totalMinutes > count * 1440) {
      throw new ServiceError('UNAVAILABLE');
    }
    return { count, totalMinutes };
  }

  async record(input: Write): Promise<Receipt> {
    const write = request(input);
    const account = this.#account(write.uid);
    const operation = account.collection('mcpReceipts').doc(write.operationId);
    const linked = this.#requireLink || write.linkId !== undefined;
    const readReceipt = async (transaction: Transaction) => {
      // Firestore retries must check the same binding before releasing a receipt or creating an entry.
      if (linked) {
        if (typeof write.linkId !== 'string' || !/^[a-f0-9]{64}$/.test(write.linkId)) throw new ServiceError('DENIED');
        const link = this.#db.collection('mcpAccountLinks').doc(write.linkId);
        const current = (await transaction.get(link)).data();
        if (!isDeepStrictEqual(current, { uid: write.uid, active: true })) throw new ServiceError('DENIED');
      }
      return (await transaction.get(operation)).data();
    };
    return this.#db.runTransaction(async transaction => {
      const saved = await readReceipt(transaction);
      if (saved) return replay(saved, write);

      const card = readCard(await transaction.get(account.collection('cards').doc(write.cardId)));
      const entries = readEntries(await transaction.get(dayQuery(account, write.day)));
      const { entry, remove, overwrite, receipt } = prepare(write, card, entries);
      if (linked && (overwrite || remove.size)) throw new ServiceError('DENIED');
      const collection = account.collection('entries');
      const target = collection.doc(entry.id);
      // A create also protects IDs belonging to another ending day.
      if (overwrite) transaction.set(target, entry);
      else transaction.create(target, entry);
      for (const id of remove) transaction.delete(collection.doc(id));
      transaction.create(operation, { ...receipt, fingerprint: write.fingerprint });
      return receipt;
    }).catch(async (error: unknown) => {
      // ALREADY_EXISTS can refer to either a competing receipt or an unrelated entry.
      if (error instanceof Error && 'code' in error && error.code === 6) {
        const saved = linked
          ? await this.#db.runTransaction(readReceipt).catch(storageError)
          : (await operation.get().catch(storageError)).data();
        if (saved) return replay(saved, write);
        throw new ServiceError('CONFLICT');
      }
      return storageError(error);
    });
  }
}
