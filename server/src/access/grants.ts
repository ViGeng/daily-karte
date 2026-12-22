import { createHash } from 'node:crypto';
import { Timestamp, type Firestore } from '@google-cloud/firestore';
import { errors, type Adapter, type AdapterFactory, type AdapterPayload } from 'oidc-provider';
import { z } from 'zod';

export type Renewal = {
  db: Firestore;
  active: (subject: string, issuedAt: number) => Promise<boolean>;
};
export const maximumLifetime = 30 * 24 * 60 * 60;
const now = () => Math.floor(Date.now() / 1000);
const identifier = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const base = { iat: z.int().positive(), exp: z.int().positive() };
const owner = { ...base, accountId: z.string().regex(/^[a-f0-9]{64}$/), clientId: z.string().min(1) };
const token = { ...owner, grantId: identifier, scope: z.string().min(1), gty: z.string() };
// Only these provider fields survive a restart. In particular, jti is the bearer value.
const artifact = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('Grant'), ...owner, resources: z.record(z.string(), z.string()) }),
  z.object({ kind: z.literal('AccessToken'), ...token, aud: z.string() }),
  z.object({
    kind: z.literal('RefreshToken'), ...token, resource: z.string(),
    iiat: z.int().positive(), authTime: z.int().positive(), rotations: z.int().nonnegative(),
  }),
  z.object({ kind: z.literal('ReplayDetection'), ...base }),
]);

function duplicate(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 6;
}

// Interactive sign-in and the authorization code deliberately stay local to the current process.
function transient(revoke: (id: string) => Promise<void>): Adapter {
  const values = new Map<string, AdapterPayload>();
  return {
    async upsert(id, data) {
      if (values.size >= 1000 && !values.has(id)) values.delete(values.keys().next().value!);
      values.set(id, data);
    },
    async destroy(id) { values.delete(id); },
    async find(id) { return values.get(id); },
    async findByUid(uid) { return [...values.values()].find(record => record.uid === uid); },
    async findByUserCode() { return undefined; },
    async consume(id) {
      const current = values.get(id);
      if (!current || current.consumed) {
        if (current?.grantId) await revoke(current.grantId);
        throw new errors.InvalidGrant();
      }
      current.consumed = now();
    },
    async revokeByGrantId(grantId) {
      for (const [id, data] of values) if (data.grantId === grantId) values.delete(id);
    },
  };
}

export function grantAdapter(issuer: string, { db, active }: Renewal, seconds = now): AdapterFactory {
  const ref = (kind: string, id: string) => db.collection('mcpOAuth').doc(
    createHash('sha256').update(JSON.stringify([issuer, kind, id])).digest('hex'),
  );
  async function revoke(grantId: string) {
    try {
      await ref('Revoked', grantId).create({ expiresAt: Timestamp.fromMillis((seconds() + maximumLifetime) * 1000) });
    } catch (error) {
      if (!duplicate(error)) throw error;
    }
  }

  return kind => {
    if (!['Grant', 'AccessToken', 'RefreshToken', 'ReplayDetection'].includes(kind)) return transient(revoke);
    async function find(id: string) {
      if (!identifier.safeParse(id).success) return;
      const refs = [ref(kind, id)];
      if (kind === 'Grant') refs.push(ref('Revoked', id));
      if (kind === 'RefreshToken') refs.push(ref('Consumed', id));
      const [row, marker] = await db.getAll(...refs);
      if (!row.exists) return;
      const body = artifact.parse(row.get('body'));
      if (body.kind !== kind || body.exp <= seconds() || body.iat > seconds()
          || body.exp > body.iat + maximumLifetime) return;
      if (body.kind === 'Grant' && (marker.exists || await active(body.accountId, body.iat) !== true
          || body.exp <= seconds())) return;
      return { ...body, jti: id, ...(marker?.exists && { consumed: true }) };
    }
    return {
      async upsert(id, data) {
        const body = artifact.parse(data);
        if (!identifier.safeParse(id).success || body.kind !== kind || body.exp <= seconds()
          || body.exp > body.iat + maximumLifetime) throw new errors.InvalidGrant();
        try {
          await ref(kind, id).create({ body, expiresAt: Timestamp.fromMillis(body.exp * 1000) });
        } catch (error) {
          if (!duplicate(error)) throw error;
          if (kind === 'ReplayDetection') throw new errors.InvalidClientAuth();
          throw new errors.InvalidGrant();
        }
      },
      find,
      async findByUid() { return undefined; },
      async findByUserCode() { return undefined; },
      async consume(id) {
        const record = await find(id);
        if (record?.kind !== 'RefreshToken') throw new errors.InvalidGrant();
        try {
          await ref('Consumed', id).create({ expiresAt: Timestamp.fromMillis(record.exp * 1000) });
        } catch (error) {
          if (!duplicate(error)) throw error;
          // Two instances may both have read the old token before either one consumed it.
          await revoke(record.grantId);
          throw new errors.InvalidGrant();
        }
      },
      async destroy(id) {
        if (kind === 'Grant') return revoke(id);
        const record = await find(id);
        if (record && 'grantId' in record) await revoke(record.grantId);
      },
      revokeByGrantId: revoke,
    };
  };
}
