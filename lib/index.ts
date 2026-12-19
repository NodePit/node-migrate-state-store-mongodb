import * as migrate from 'migrate';
import { Collection, MongoClient, MongoServerError, Db } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import { callbackify, promisify } from 'node:util';

interface Options {
  uri: string;
  collectionName?: string | undefined;
  /** Optionally specify a collection to use for locking. This is intended for
   * clusters with multiple nodes to ensure that not more than one migration
   * can run at any given time. You must use the `synchronizedMigration` or
   * `synchronizedUp` function, instead of triggering the migration via
   * `migrate` directly. */
  lockCollectionName?: string | undefined;
  /** How long the lock stays valid without being renewed, in milliseconds.
   * While a migration runs, the lock is renewed every third of this time, so
   * if its holder dies, other instances can take it over once it expires.
   * Choose it longer than the event loop may be blocked during a migration.
   * Default: one minute. */
  lockLeaseMs?: number | undefined;
  /** How long to wait for the lock, in milliseconds, before failing with an
   * error. Default: wait forever. */
  lockTimeoutMs?: number | undefined;
}

const defaultLockLeaseMs = 60 * 1000;

export type MongoMigrationOptions = migrate.MigrationOptions & { stateStore: MongoStateStore };

export class MongoStateStore {
  private readonly collectionName: string;
  readonly mongodbHost: string;
  readonly lockCollectionName?: string | undefined;
  readonly lockLeaseMs: number;
  readonly lockTimeoutMs?: number | undefined;

  constructor(objectOrHost: Options | string) {
    const options: Options = typeof objectOrHost === 'string' ? { uri: objectOrHost } : objectOrHost;
    this.mongodbHost = options.uri;
    this.collectionName = options.collectionName ?? 'migrations';
    this.lockCollectionName = options.lockCollectionName;
    this.lockLeaseMs = options.lockLeaseMs ?? defaultLockLeaseMs;
    this.lockTimeoutMs = options.lockTimeoutMs;
    if (!(Number.isFinite(this.lockLeaseMs) && this.lockLeaseMs > 0)) {
      throw new Error(`\`lockLeaseMs\` must be a positive number, but is ${this.lockLeaseMs}`);
    }
    if (this.lockTimeoutMs !== undefined && !(this.lockTimeoutMs >= 0)) {
      throw new Error(`\`lockTimeoutMs\` must be zero or more, but is ${this.lockTimeoutMs}`);
    }
  }

  load(fn: (err?: any, set?: any) => void): void {
    dbRequestCallback(fn, this.mongodbHost, async db => {
      const result = await db.collection(this.collectionName).find({}).toArray();
      if (result.length > 1) {
        throw new Error(`Expected exactly one result, but got ${result.length}`);
      }
      if (result.length === 0) {
        console.log('No migrations found, probably running the very first time');
        return {};
      }
      return result[0];
    });
  }

  save(set: any, fn: (err?: any) => void): void {
    const { migrations, lastRun } = set;
    dbRequestCallback(fn, this.mongodbHost, db =>
      db.collection(this.collectionName).replaceOne({}, { migrations, lastRun }, { upsert: true })
    );
  }
}

/**
 * Wraps the migrations with a lock. This prevents in clustered
 * environments that the migrations run on more than one machine simultaneously.
 * To use the locking functionality, you must set the `lockCollectionName`
 * in the `MongoStateStore` options.
 *
 * Example usage:
 *
 * ```
 * await synchronizedMigration({
 *   stateStore: new MongoStateStore({
 *     uri: 'mongodb://localhost/db',
 *     lockCollectionName: 'migrationlock'
 *   })
 * }, async migrationSet => {
 *   // one instance at a time
 *   await promisify(loadedSet.up).call(loadedSet);
 * })
 * ```
 *
 * @param opts The migration options
 * @param callback Callback which is guaranteed to be run synchronized, i.e.
 *                 only on one instance at a given time
 */
export async function synchronizedMigration(
  opts: MongoMigrationOptions,
  callback: (set: migrate.MigrationSet) => Promise<void>
): Promise<void> {
  if (!opts.stateStore) {
    throw new Error('No `stateStore` in migration options');
  }
  const stateStore = opts.stateStore;
  if (!(stateStore instanceof MongoStateStore)) {
    throw new Error('Given `stateStore` is not `MongoStateStore`');
  }
  const lockCollectionName = stateStore.lockCollectionName;
  if (typeof lockCollectionName !== 'string') {
    throw new Error('`lockCollectionName` in MongoStateStore is not set');
  }

  const client = await MongoClient.connect(stateStore.mongodbHost);
  try {
    const collection = client.db().collection<LockDocument>(lockCollectionName);
    // Acquired outside the `try` below: if acquiring fails, the lock is
    // someone else’s, and it must not be released.
    const lock = await acquireLock(collection, stateStore.lockLeaseMs, stateStore.lockTimeoutMs);
    try {
      const set = await promisify(migrate.load)(opts);
      await callback(set);
    } finally {
      await lock.release();
    }
  } finally {
    await client.close();
  }
}

export async function synchronizedUp(opts: MongoMigrationOptions): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  await synchronizedMigration(opts, async loadedSet => promisify(loadedSet.up).call(loadedSet));
}

/** Promised-based wrapper around a DB request which properly handles connect and close. */
async function dbRequest<T>(url: string, callback: (db: Db) => Promise<T>): Promise<T> {
  let client: MongoClient | undefined;
  try {
    client = await MongoClient.connect(url);
    const db = client.db();
    return await callback(db);
  } finally {
    await client?.close();
  }
}

/** Callback-based wrapper around a DB request which properly handles connect and close. */
function dbRequestCallback<T>(
  callback: (err: NodeJS.ErrnoException | null, result: T) => void,
  url: string,
  dbCallback: (db: Db) => Promise<T>
): void {
  callbackify(dbRequest)(url, dbCallback, callback);
}

/** The single document in the lock collection while the lock is taken. */
interface LockDocument {
  lock: 'lock';
  /** A random ID of the `synchronizedMigration` call that holds the lock. */
  owner: string;
  /** Set and compared on the MongoDB server’s clock, so the clocks of the
   * instances don’t matter. Missing in locks taken by versions before 6.1.0. */
  expiresAt?: Date;
}

interface Lock {
  release: () => Promise<void>;
}

/** How long a lock without `expiresAt`, taken by a version before 6.1.0, is
 * held at most, counted from its creation. Those versions don’t renew the
 * lock, so this has to cover a whole migration. */
const legacyLockMaxAgeMs = 60 * 60 * 1000;

/** How often to log while waiting for the lock. */
const waitingMessageIntervalMs = 60 * 1000;

const pollIntervalMs = 100;

/** A server-side expression for “now plus `ms`”. */
function serverTimePlus(ms: number) {
  return { $add: ['$$NOW', ms] };
}

async function acquireLock(
  collection: Collection<LockDocument>,
  leaseMs: number,
  timeoutMs: number | undefined
): Promise<Lock> {
  // index is needed for atomicity:
  // https://docs.mongodb.com/manual/reference/method/db.collection.update/#use-unique-indexes
  // https://groups.google.com/forum/#!topic/mongodb-user/-fucdS-7kIU
  // https://stackoverflow.com/questions/33346175/mongodb-upsert-operation-seems-not-atomic-which-throws-duplicatekeyexception/34784533
  await collection.createIndex({ lock: 1 }, { unique: true });

  const owner = randomUUID();
  const startedAt = Date.now();
  let lastMessageAt: number | undefined;
  for (;;) {
    if (await tryAcquireLock(collection, owner, leaseMs)) {
      break;
    }
    const now = Date.now();
    if (typeof timeoutMs === 'number' && now - startedAt >= timeoutMs) {
      throw new Error(
        `Timed out after ${timeoutMs} ms waiting for the migration lock in collection “${collection.collectionName}”. ` +
          'If no migration is running, delete the document in that collection.'
      );
    }
    if (lastMessageAt === undefined || now - lastMessageAt >= waitingMessageIntervalMs) {
      console.log(
        `Waiting for migration lock release in collection “${collection.collectionName}” (${Math.round((now - startedAt) / 1000)} s so far) …`
      );
      lastMessageAt = now;
    }
    await setTimeout(pollIntervalMs);
  }

  const stopRenewing = renewLockUntilStopped(collection, owner, leaseMs);
  return {
    release: async () => {
      await stopRenewing();
      // filtered by owner, so that a lock which expired and was taken over
      // by another instance stays
      await collection.deleteOne({ lock: 'lock', owner });
    }
  };
}

async function tryAcquireLock(collection: Collection<LockDocument>, owner: string, leaseMs: number): Promise<boolean> {
  try {
    // No document matches the filter, because `owner` is new. So this either
    // inserts the lock, or fails on the unique index if someone holds it.
    // An update pipeline instead of `insertOne`, so that `expiresAt` is set
    // on the server’s clock.
    await collection.updateOne({ lock: 'lock', owner }, [{ $set: { expiresAt: serverTimePlus(leaseMs) } }], {
      upsert: true
    });
    return true;
  } catch (err) {
    if (!(err instanceof MongoServerError && err.code === 11000)) {
      throw err;
    }
  }

  // Someone holds the lock. Take it over if it expired.
  const result = await collection.updateOne(
    {
      lock: 'lock',
      $expr: {
        $lt: [{ $ifNull: ['$expiresAt', { $add: [{ $toDate: '$_id' }, legacyLockMaxAgeMs] }] }, '$$NOW']
      }
    },
    [{ $set: { owner, expiresAt: serverTimePlus(leaseMs) } }]
  );
  if (result.modifiedCount > 0) {
    console.log(`Took over an expired migration lock in collection “${collection.collectionName}”`);
    return true;
  }
  return false;
}

/** Extends the lock’s expiry every third of the lease, until the returned
 * function is called. */
function renewLockUntilStopped(
  collection: Collection<LockDocument>,
  owner: string,
  leaseMs: number
): () => Promise<void> {
  const controller = new AbortController();
  const loop = (async () => {
    for (;;) {
      try {
        await setTimeout(leaseMs / 3, undefined, { signal: controller.signal });
      } catch {
        return; // aborted
      }
      try {
        const result = await collection.updateOne({ lock: 'lock', owner }, [
          { $set: { expiresAt: serverTimePlus(leaseMs) } }
        ]);
        if (result.matchedCount === 0) {
          console.error(
            `Lost the migration lock in collection “${collection.collectionName}”: it expired and another instance may be migrating at the same time. ` +
              'Increase `lockLeaseMs` if migrations block the event loop for long.'
          );
          return;
        }
      } catch (err) {
        // The lock is still ours until it expires, so keep trying.
        console.error('Could not renew the migration lock:', err);
      }
    }
  })();
  return async () => {
    controller.abort();
    await loop;
  };
}
