import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { MongoMigrationOptions, MongoStateStore, synchronizedMigration, synchronizedUp } from '../lib/index';
import { MongoClient, ObjectId } from 'mongodb';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import path from 'node:path';

const migrationDoc = {
  migrations: [
    {
      title: '1587915479438-my-migration.js',
      description: null,
      timestamp: 1587919095301.0
    }
  ],
  lastRun: '1587915479438-my-migration.js'
};

const mongoUrl = process.env.MONGO_URL as string;

describe('migrate MongoDB state store', () => {
  const defaultCollectionName = 'migrations';

  let client: MongoClient;

  beforeAll(async () => {
    client = await MongoClient.connect(mongoUrl);
  });

  beforeEach(async () => {
    await cleanAllCollections(client);
  });

  afterAll(async () => {
    await client.close();
  });

  describe('initialization', () => {
    it('can be instantiated', () => {
      const stateStore = new MongoStateStore('foo');
      expect(stateStore).toBeInstanceOf(Object);
    });

    it('can be instantiated with options object', () => {
      const stateStore = new MongoStateStore({
        uri: 'foo',
        collectionName: 'custom_migrations'
      });
      expect(stateStore).toBeInstanceOf(Object);
    });
  });

  describe('errors', () => {
    it('throws error when connection fails', async () => {
      const stateStore = new MongoStateStore('invalid_url');
      await expect(() => promisify<void>(callback => stateStore.load(callback))()).rejects.toThrow();
    });
  });

  describe('loading state', () => {
    it('throws error when migrations collection contains more than one document', async () => {
      await client
        .db()
        .collection(defaultCollectionName)
        .insertOne({ ...migrationDoc });
      await client
        .db()
        .collection(defaultCollectionName)
        .insertOne({ ...migrationDoc });
      const stateStore = new MongoStateStore(mongoUrl);
      await expect(() => promisify<void>(callback => stateStore.load(callback))()).rejects.toThrow(
        'Expected exactly one result, but got 2'
      );
    });

    it('returns empty object when migration collection is empty', async () => {
      const stateStore = new MongoStateStore(mongoUrl);
      const result = await promisify<any>(callback => stateStore.load(callback))();
      expect(result).toEqual({});
    });

    it('returns migrations document', async () => {
      await client
        .db()
        .collection(defaultCollectionName)
        .insertOne({ ...migrationDoc });
      const stateStore = new MongoStateStore(mongoUrl);
      const result = await promisify<any>(callback => stateStore.load(callback))();
      expect(result).toMatchObject(migrationDoc);
    });

    it('returns migrations document from custom collection', async () => {
      const customCollectionName = '__custom_migrations';
      const customMigrationDoc = { ...migrationDoc, lastRun: `${new Date().getTime()}-my-migration.js` };
      await client
        .db()
        .collection(customCollectionName)
        .insertOne({ ...customMigrationDoc });
      const stateStore = new MongoStateStore({
        uri: mongoUrl,
        collectionName: customCollectionName
      });
      const result = await promisify<any>(callback => stateStore.load(callback))();
      expect(result).toMatchObject(customMigrationDoc);
    });
  });

  describe('saving state', () => {
    it('inserts new document into empty migrations collection', async () => {
      const stateStore = new MongoStateStore(mongoUrl);
      await promisify<void>(callback => stateStore.save(migrationDoc, callback))();
      const docs = await client.db().collection(defaultCollectionName).find({}).toArray();
      expect(docs).toHaveLength(1);
      expect(docs[0]).toMatchObject(migrationDoc);
    });

    it('inserts new document into empty custom migrations collection', async () => {
      const customCollectionName = '__custom_migrations';
      const stateStore = new MongoStateStore({
        uri: mongoUrl,
        collectionName: customCollectionName
      });
      await promisify<void>(callback => stateStore.save(migrationDoc, callback))();
      const docs = await client.db().collection(customCollectionName).find({}).toArray();
      expect(docs).toHaveLength(1);
      expect(docs[0]).toMatchObject(migrationDoc);
    });

    it('replaces existing document in migrations collection', async () => {
      await client.db().collection(defaultCollectionName).insertOne({});
      const stateStore = new MongoStateStore(mongoUrl);
      await promisify<void>(callback => stateStore.save(migrationDoc, callback))();
      const docs = await client.db().collection(defaultCollectionName).find({}).toArray();
      expect(docs).toHaveLength(1);
      expect(docs[0]).toMatchObject(migrationDoc);
    });
  });
});

describe('migrate MongoDB state store with locking', () => {
  const collectionName = 'migrations';
  const lockCollectionName = 'migrationlock';
  const testCollectionName = 'test';

  let client: MongoClient;

  beforeAll(async () => {
    client = await MongoClient.connect(mongoUrl);
  });

  beforeEach(async () => {
    await cleanAllCollections(client);
  });

  afterAll(async () => {
    await client.close();
  });

  it('creates lock entry in database upon load', async () => {
    const migrationOptions: MongoMigrationOptions = {
      stateStore: new MongoStateStore({
        uri: mongoUrl,
        collectionName: collectionName,
        lockCollectionName: lockCollectionName
      }),
      migrationsDirectory: path.join(__dirname, './migrations')
    };
    let numDocsInLockCollection: number | undefined;
    await synchronizedMigration(migrationOptions, async () => {
      // lockCollection should have exactly one entry
      numDocsInLockCollection = await client.db().collection(lockCollectionName).countDocuments();
    });
    expect(numDocsInLockCollection).toEqual(1);
  });

  it('deletes lock entry in database upon save', async () => {
    const migrationOptions: MongoMigrationOptions = {
      stateStore: new MongoStateStore({
        uri: mongoUrl,
        collectionName: collectionName,
        lockCollectionName: lockCollectionName
      }),
      migrationsDirectory: path.join(__dirname, './migrations')
    };
    await synchronizedMigration(migrationOptions, async () => {
      // nothing to do
    });
    // lockCollection should have no entry
    const numDocsInLockCollection = await client.db().collection(lockCollectionName).countDocuments();
    expect(numDocsInLockCollection).toEqual(0);
  });

  it('properly releases lock when running sequentially', async () => {
    const migrationOptions: MongoMigrationOptions = {
      stateStore: new MongoStateStore({
        uri: mongoUrl,
        collectionName: collectionName,
        lockCollectionName: lockCollectionName
      }),
      migrationsDirectory: path.join(__dirname, './migrations')
    };

    for (let i = 0; i < 10; i++) {
      await synchronizedUp(migrationOptions);
    }

    const docsInTestCollection = await client.db().collection(testCollectionName).find({}).toArray();
    expect(docsInTestCollection).toHaveLength(1);
  });

  it('properly releases lock when running in parallel', async () => {
    const migrationOptions: MongoMigrationOptions = {
      stateStore: new MongoStateStore({
        uri: mongoUrl,
        collectionName: collectionName,
        lockCollectionName: lockCollectionName
      }),
      migrationsDirectory: path.join(__dirname, './migrations')
    };

    const promises: Promise<void>[] = [];

    // simulate ten nodes
    for (let i = 0; i < 10; i++) {
      promises.push(synchronizedUp(migrationOptions));
    }

    await Promise.all(promises);

    const docsInTestCollection = await client.db().collection(testCollectionName).find({}).toArray();
    expect(docsInTestCollection).toHaveLength(1);
  });

  describe('lock expiry', () => {
    function createOptions(storeOptions: { lockLeaseMs?: number; lockTimeoutMs?: number }): MongoMigrationOptions {
      return {
        stateStore: new MongoStateStore({ uri: mongoUrl, collectionName, lockCollectionName, ...storeOptions }),
        migrationsDirectory: path.join(__dirname, './migrations')
      };
    }

    async function insertForeignLock(fields: Record<string, unknown>): Promise<void> {
      await client
        .db()
        .collection(lockCollectionName)
        .insertOne({ lock: 'lock', ...fields });
    }

    it('takes over an expired lock', async () => {
      await insertForeignLock({ owner: 'dead', expiresAt: new Date(Date.now() - 1000) });
      let ran = false;
      await synchronizedMigration(createOptions({ lockTimeoutMs: 5000 }), () => {
        ran = true;
        return Promise.resolve();
      });
      expect(ran).toBe(true);
      expect(await client.db().collection(lockCollectionName).countDocuments()).toEqual(0);
    });

    it('times out with an error naming the collection while the lock is held', async () => {
      await insertForeignLock({ owner: 'alive', expiresAt: new Date(Date.now() + 60_000) });
      let ran = false;
      await expect(() =>
        synchronizedMigration(createOptions({ lockTimeoutMs: 300 }), () => {
          ran = true;
          return Promise.resolve();
        })
      ).rejects.toThrow(`waiting for the migration lock in collection “${lockCollectionName}”`);
      expect(ran).toBe(false);
      // the failed acquire must not release someone else’s lock
      const lock = await client.db().collection(lockCollectionName).findOne({});
      expect(lock).toMatchObject({ owner: 'alive' });
    });

    it('takes over a lock without expiry from an older version once it is old enough', async () => {
      const twoHoursAgo = Math.floor((Date.now() - 2 * 60 * 60 * 1000) / 1000);
      await insertForeignLock({ _id: ObjectId.createFromTime(twoHoursAgo) });
      let ran = false;
      await synchronizedMigration(createOptions({ lockTimeoutMs: 5000 }), () => {
        ran = true;
        return Promise.resolve();
      });
      expect(ran).toBe(true);
    });

    it('keeps a recent lock without expiry from an older version', async () => {
      await insertForeignLock({});
      await expect(() =>
        synchronizedMigration(createOptions({ lockTimeoutMs: 300 }), () => Promise.resolve())
      ).rejects.toThrow('Timed out');
      expect(await client.db().collection(lockCollectionName).countDocuments()).toEqual(1);
    });

    it('renews the lock while a migration runs longer than the lease', async () => {
      const options = createOptions({ lockLeaseMs: 300 });
      const intervals: { start: number; end: number }[] = [];
      const run = () =>
        synchronizedMigration(options, async () => {
          const start = Date.now();
          await setTimeout(1000);
          intervals.push({ start, end: Date.now() });
        });
      await Promise.all([run(), run()]);
      expect(intervals).toHaveLength(2);
      const [first, second] = intervals.sort((a, b) => a.start - b.start);
      expect(second!.start).toBeGreaterThanOrEqual(first!.end);
    });

    it('does not delete a lock that another instance took over', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await synchronizedMigration(createOptions({ lockLeaseMs: 300 }), async () => {
          // simulate another instance taking over the lock
          await client
            .db()
            .collection(lockCollectionName)
            .updateOne({ lock: 'lock' }, { $set: { owner: 'other' } });
          await setTimeout(300);
        });
        const lock = await client.db().collection(lockCollectionName).findOne({});
        expect(lock).toMatchObject({ owner: 'other' });
        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('Lost the migration lock'));
      } finally {
        consoleError.mockRestore();
      }
    });
  });
});

describe('parameter validation', () => {
  it('throws if migration opts has no stateStore', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
    await expect(() => synchronizedMigration({} as any, () => Promise.resolve())).rejects.toThrow(
      'No `stateStore` in migration options'
    );
  });
  it('throws if stateStore is not a MongoStateStore', async () => {
    await expect(() =>
      // eslint-disable-next-line @typescript-eslint/no-unsafe-argument
      synchronizedMigration({ stateStore: 'migrations' } as any, () => Promise.resolve())
    ).rejects.toThrow('Given `stateStore` is not `MongoStateStore`');
  });
  it('throws if lockCollectionName is not set', async () => {
    await expect(() =>
      synchronizedMigration({ stateStore: new MongoStateStore(mongoUrl) }, () => Promise.resolve())
    ).rejects.toThrow('`lockCollectionName` in MongoStateStore is not set');
  });
  it('throws if lockLeaseMs is not positive', () => {
    expect(() => new MongoStateStore({ uri: mongoUrl, lockLeaseMs: 0 })).toThrow(
      '`lockLeaseMs` must be a positive number'
    );
  });
  it('throws if lockTimeoutMs is negative', () => {
    expect(() => new MongoStateStore({ uri: mongoUrl, lockTimeoutMs: -1 })).toThrow(
      '`lockTimeoutMs` must be zero or more'
    );
  });
});

async function cleanAllCollections(client: MongoClient): Promise<void> {
  const collections = await client.db().collections();
  const cleanupPromises = Object.values(collections).map(async collection => {
    try {
      await collection.deleteMany({});
    } catch {
      // Ignore errors - collection might not exist
    }
  });
  await Promise.all(cleanupPromises);
}
