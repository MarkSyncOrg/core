import { beforeEach, describe, expect, it } from 'vitest';
import {
  type Bookmark,
  BookmarkContainer,
  deserializeBookmarks,
  serializeBookmarks,
  stripIds,
} from '../bookmarks/bookmark';
import { decryptData, encryptData, getPasswordHash } from '../crypto/crypto';
import { SyncConflictError, SyncNotUploadedError, UnexpectedResponseError } from '../errors';
import { MemoryStorageArea } from '../storage/storage-area';
import { type SyncDirection, SyncStore } from '../storage/sync-store';
import { type ApiClient, SyncEngine } from './sync-engine';

// A payload of '' is what the service holds before a sync's first upload. No key
// authenticates it, so it proves no password and is no reason to delete anything.

const SERVICE_URL = 'https://api.example.org';
const SYNC_ID = '52758cb942814faa9ab255208025ae65';
const page = (name: string): Bookmark => ({ title: name, url: `https://${name}.org/` });
const bookmarklet: Bookmark = { title: 'Let', url: 'javascript:void(0)' };
const toolbar = (...children: Bookmark[]): Bookmark[] => [
  { title: BookmarkContainer.Toolbar, children },
];

let payload: string;
let revision: number;
let area: MemoryStorageArea;
let store: SyncStore;
let tree: Bookmark[];
let engine: SyncEngine;

const api: ApiClient = {
  getInfo: async () => ({ status: 1, version: '1.1.13', location: '', maxSyncSize: 1, message: '' }),
  createSync: async () => ({ id: SYNC_ID, lastUpdated: `T${revision}`, version: '1' }),
  getSync: async () => ({ bookmarks: payload, version: '1', lastUpdated: `T${revision}` }),
  getLastUpdated: async () => `T${revision}`,
  updateSync: async (_id, bookmarks, lastUpdated) => {
    if (lastUpdated !== `T${revision}`) {
      throw new SyncConflictError();
    }
    payload = bookmarks;
    revision += 1;
    return `T${revision}`;
  },
};

async function upload(bookmarks: Bookmark[]): Promise<void> {
  payload = await encryptData(
    serializeBookmarks(bookmarks),
    await getPasswordHash('pw', SYNC_ID),
  );
  revision += 1;
}

async function uploaded(): Promise<Bookmark[]> {
  const json = await decryptData(payload, await getPasswordHash('pw', SYNC_ID));
  return stripIds(deserializeBookmarks(json));
}

function losePayload(): void {
  payload = '';
  revision += 1;
}

const join = () => engine.enableExistingSync(SERVICE_URL, SYNC_ID, 'pw');

beforeEach(() => {
  payload = '';
  revision = 1;
  tree = toolbar(page('local'));
  area = new MemoryStorageArea();
  store = new SyncStore(area);
  engine = new SyncEngine({
    store,
    provider: {
      getBookmarks: async () => structuredClone(tree),
      setBookmarks: async (bookmarks) => {
        tree = structuredClone(bookmarks);
      },
    },
    appVersion: '1',
    createApi: () => api,
  });
});

describe('joining a sync that was never uploaded', () => {
  it.each<SyncDirection>(['two-way', 'pull-only', 'push-only'])(
    'is refused and changes nothing (%s)',
    async (syncDirection) => {
      await store.setSettings({ syncDirection });
      await expect(join()).rejects.toBeInstanceOf(SyncNotUploadedError);
      expect(tree).toEqual(toolbar(page('local')));
      expect(payload).toBe('');
      expect(await store.isSyncEnabled()).toBe(false);
      expect(await store.getSyncInfo()).toBeUndefined();
    },
  );
});

describe('a payload that is gone after a device has synced', () => {
  beforeEach(async () => {
    await upload(toolbar(page('a'), bookmarklet));
    await join();
  });

  it.each(['sync', 'pull', 'forcePull'] as const)('is not applied by %s', async (operation) => {
    losePayload();
    await expect(engine[operation]()).rejects.toBeInstanceOf(UnexpectedResponseError);
    expect(tree).toEqual(toolbar(page('a')));
    expect(await engine.isDirty()).toBe(false);
  });

  it('is not merged into local edits, which stay to be uploaded', async () => {
    tree = toolbar(page('a'), page('edit'));
    losePayload();
    await expect(engine.sync()).rejects.toBeInstanceOf(UnexpectedResponseError);
    expect(tree).toEqual(toolbar(page('a'), page('edit')));
    expect(await engine.isDirty()).toBe(true);
  });

  it('is not applied by a receive-only device', async () => {
    await store.setSettings({ syncDirection: 'pull-only' });
    losePayload();
    await expect(engine.sync()).rejects.toBeInstanceOf(UnexpectedResponseError);
    expect(tree).toEqual(toolbar(page('a')));
  });

  it('does not stop later syncs once the service recovers', async () => {
    const before = payload;
    losePayload();
    await expect(engine.sync()).rejects.toBeInstanceOf(UnexpectedResponseError);
    payload = before;
    expect(await engine.sync()).toBe('pulled');
    expect(tree).toEqual(toolbar(page('a')));
  });

  it('can be put back by a force push, held-back bookmarklets included', async () => {
    losePayload();
    await engine.forcePush();
    expect(await uploaded()).toEqual(toolbar(page('a'), bookmarklet));
    expect(await engine.sync()).toBe('idle');
  });

  it('is put back by a send-only device, held-back bookmarklets included', async () => {
    await store.setSettings({ syncDirection: 'push-only' });
    tree = toolbar(page('a'), page('edit'));
    losePayload();
    expect(await engine.sync()).toBe('pushed');
    expect(await uploaded()).toEqual(toolbar(page('a'), bookmarklet, page('edit')));
  });

  it('is not read as "nothing held back" when the record is missing', async () => {
    // As after an upgrade from a version that did not keep the record.
    await area.remove('heldBackBookmarks');
    const before = payload;
    payload = '';
    tree = toolbar(page('a'), page('edit'));
    await expect(engine.sync()).rejects.toBeInstanceOf(UnexpectedResponseError);
    payload = before;
    expect(await engine.sync()).toBe('pushed');
    expect(await uploaded()).toEqual(toolbar(page('a'), bookmarklet, page('edit')));

    payload = '';
    revision += 1;
    await engine.forcePush();
    expect(await uploaded()).toEqual(toolbar(page('a'), bookmarklet, page('edit')));
  });

  it('is refused even when this device carries only held-back bookmarks', async () => {
    await upload([bookmarklet]);
    await engine.sync();
    losePayload();
    await expect(engine.sync()).rejects.toBeInstanceOf(UnexpectedResponseError);
  });
});

it('lets a device that joined an empty sync under an earlier version make the first upload', async () => {
  await store.setSyncInfo({
    serviceUrl: SERVICE_URL,
    syncId: SYNC_ID,
    passwordHash: await getPasswordHash('pw', SYNC_ID),
  });
  await store.setCachedState('[]', []);
  await store.setLastUpdated('T1');
  await store.setSyncEnabled(true);
  revision = 2;
  expect(await engine.sync()).toBe('merged');
  expect(await uploaded()).toEqual(toolbar(page('local')));
});
