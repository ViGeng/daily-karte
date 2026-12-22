import { setTimeout as delay } from 'node:timers/promises';
import { FieldPath, type Firestore } from '@google-cloud/firestore';
import { ServiceError } from '../contracts.ts';
import { identifier } from '../domain/index.ts';

const maximum = 1_000_000;

export async function takeRequest(db: Firestore, uid: string, limit: number, now = Date.now()): Promise<boolean> {
  if (!identifier.safeParse(uid).success || !Number.isSafeInteger(limit) || limit < 1 || limit > maximum
      || !Number.isSafeInteger(now) || now < 0) throw new ServiceError('INVALID_INPUT');
  const minute = Math.floor(now / 60_000);
  const prefix = minute + '-';
  const usage = db.collection('users').doc(uid).collection('mcpUsage');
  const id = FieldPath.documentId();
  // The period immediately follows the hyphen in document ID order.
  const latest = usage.where(id, '>=', prefix).where(id, '<', minute + '.').orderBy(id).limit(1).select();
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      const [previous] = (await latest.get()).docs;
      const ordinal = previous?.id.slice(prefix.length);
      if (ordinal !== undefined && !/^[0-9]{6}$/.test(ordinal)) throw new ServiceError('UNAVAILABLE');
      // Firestore scans document IDs in ascending order, so slots count down from a fixed ceiling.
      const previousSlot = Number(ordinal ?? maximum);
      if (maximum - previousSlot >= limit) return false;
      // Only one replica can claim this slot. A collision must read the latest ordinal again.
      await usage.doc(prefix + String(previousSlot - 1).padStart(6, '0')).create({});
      return true;
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code !== 6 && code !== 10) throw new ServiceError('UNAVAILABLE');
      await delay(Math.random() * Math.min(100, 4 * 2 ** attempt));
    }
  }
  throw new ServiceError('UNAVAILABLE');
}
