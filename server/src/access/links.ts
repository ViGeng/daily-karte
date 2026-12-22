import { createHash } from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import { z } from 'zod';
import { scopes, ServiceError } from '../contracts.ts';
import { identifier } from '../domain/index.ts';
import { createResource, oauthEndpoint, type Resource } from './resource.ts';

type Link = { issuer: string; subject: string; clientId: string; uid: string };
type Options = Omit<Parameters<typeof createResource>[0], 'lookup' | 'readPolicy'> & {
  db: Firestore;
  clientId: string;
  allowRecord?: boolean;
};
const externalId = z.string().regex(/^[^\s\p{Cc}]+$/u);
const stored = z.strictObject({ uid: identifier, active: z.boolean() });
const readScopes = [scopes.list_cards, scopes.get_summary, scopes.get_period_summary];

export function linkId({ issuer, subject, clientId }: Omit<Link, 'uid'>) {
  return createHash('sha256').update(JSON.stringify([issuer, subject, clientId])).digest('hex');
}

function reference(db: Firestore, identity: Omit<Link, 'uid'>) {
  return db.collection('mcpAccountLinks').doc(linkId(identity));
}

// Only the trusted host manages links. A restart must never revive a revoked binding.
async function setLink(db: Firestore, { issuer, subject, clientId, uid }: Link, active: boolean) {
  try {
    oauthEndpoint(issuer);
    externalId.parse(subject);
    externalId.parse(clientId);
    identifier.parse(uid);
  } catch {
    throw new ServiceError('INVALID_INPUT');
  }
  const ref = reference(db, { issuer, subject, clientId });
  try {
    await db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (!current.exists) {
        if (!active) throw new ServiceError('NOT_FOUND');
        tx.create(ref, { uid, active });
        return;
      }
      const link = stored.safeParse(current.data());
      if (!link.success) throw new ServiceError('UNAVAILABLE');
      if (link.data.uid !== uid || (active && !link.data.active)) throw new ServiceError('CONFLICT');
      if (!active && link.data.active) tx.update(ref, { active: false });
    });
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError('UNAVAILABLE');
  }
}

export function linkAccount(db: Firestore, link: Link) {
  return setLink(db, link, true);
}

export function unlinkAccount(db: Firestore, link: Link) {
  return setLink(db, link, false);
}

export function createLinkedResource({ db, clientId, allowRecord, ...options }: Options): Resource {
  if (!externalId.safeParse(clientId).success) throw new TypeError('The linked client must have an explicit identifier.');
  const permissions = allowRecord === true ? [...readScopes, scopes.record_activity] : readScopes;
  const resource = createResource({
    ...options,
    async lookup(issuer, subject, client) {
      if (client !== clientId) return undefined;
      const snapshot = await reference(db, { issuer, subject, clientId }).get();
      if (!snapshot.exists) return undefined;
      const { uid, active } = stored.parse(snapshot.data());
      if (!active) return undefined;
      return allowRecord === true ? { uid, linkId: snapshot.id } : uid;
    },
  });
  const identity = resource.identity;
  resource.metadata.scopes_supported = [...permissions];
  resource.identity = {
    async verify(header) {
      const caller = await identity.verify(header);
      const allowed = caller.scopes.filter(value => permissions.includes(value));
      if (!allowed.length) throw new ServiceError('DENIED');
      return {
        ...caller, scopes: allowed, summaryTodayOnly: true,
        policy: {
          get_period_summary: 'ask', record_activity: allowRecord === true ? 'ask' : 'deny', merge_activity: 'deny',
        },
      };
    },
  };
  return resource;
}
