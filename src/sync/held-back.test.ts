import { beforeEach, describe, expect, it } from 'vitest';
import {
  type Bookmark,
  BookmarkContainer,
  deserializeBookmarks,
  eachBookmark,
  serializeBookmarks,
  stripIds,
} from '../bookmarks/bookmark';
import { decryptData, encryptData, getPasswordHash } from '../crypto/crypto';
import { SyncConflictError } from '../errors';
import { MemoryStorageArea } from '../storage/storage-area';
import { type Settings, SyncStore } from '../storage/sync-store';
import { type ApiClient, SyncEngine } from './sync-engine';

// Two devices against one service. A device with "sync bookmarklets" off does not carry
// bookmarklets, which must never turn into deleting the ones other devices put there.

const SERVICE_URL = 'https://api.example.org';
const SYNC_ID = '52758cb942814faa9ab255208025ae65';
const LET = 'javascript:void(0)';
const page = (name: string): Bookmark => ({ title: name, url: `https://${name}.org/` });
const bookmarklet: Bookmark = { title: 'Let', url: LET };
const toolbar = (...children: Bookmark[]): Bookmark[] => [
  { title: BookmarkContainer.Toolbar, children },
];

/** A service with real conflict detection. */
class Service {
  payload = '';
  revision = 1;
  readonly api: ApiClient = {
    getInfo: async () => ({ status: 1, version: '1.1.13', location: '', maxSyncSize: 1, message: '' }),
    createSync: async () => ({ id: SYNC_ID, lastUpdated: this.stamp, version: '1' }),
    getSync: async () => ({ bookmarks: this.payload, version: '1', lastUpdated: this.stamp }),
    getLastUpdated: async () => this.stamp,
    updateSync: async (_id, bookmarks, lastUpdated) => {
      if (lastUpdated && lastUpdated !== this.stamp) {
        throw new SyncConflictError();
      }
      this.payload = bookmarks;
      this.revision += 1;
      return this.stamp;
    },
  };
  get stamp(): string {
    return `T${this.revision}`;
  }
  async write(tree: Bookmark[]): Promise<void> {
    this.payload = await encryptData(serializeBookmarks(tree), await getPasswordHash('pw', SYNC_ID));
    this.revision += 1;
  }
  async read(): Promise<Bookmark[]> {
    const json = await decryptData(this.payload, await getPasswordHash('pw', SYNC_ID));
    return stripIds(deserializeBookmarks(json));
  }
}

/** `refuses` is a browser that will not store bookmarklets, as Firefox does. */
function device(service: Service, refuses = false) {
  const area = new MemoryStorageArea();
  const store = new SyncStore(area);
  const browser = { tree: [] as Bookmark[], onWrite: async () => {} };
  const keep = (nodes: Bookmark[]): Bookmark[] =>
    nodes
      .filter(({ url }) => !refuses || !url?.startsWith('javascript:'))
      .map((node) => (node.children ? { ...node, children: keep(node.children) } : node));
  const engine = new SyncEngine({
    store,
    provider: {
      getBookmarks: async () => structuredClone(browser.tree),
      setBookmarks: async (tree) => {
        browser.tree = structuredClone(keep(tree));
        await browser.onWrite();
      },
    },
    appVersion: '1',
    createApi: () => service.api,
  });
  return {
    area,
    store,
    browser,
    engine,
    add: (node: Bookmark) => browser.tree[0]!.children!.push(node),
    join: () => engine.enableExistingSync(SERVICE_URL, SYNC_ID, 'pw'),
    set: (settings: Partial<Settings>) => store.setSettings(settings),
  };
}

const urls = (tree: Bookmark[]): string[] => {
  const found: string[] = [];
  eachBookmark(tree, ({ url }) => url && found.push(url));
  return found;
};

describe('bookmarklets a device does not carry', () => {
  let service: Service;
  let phone: ReturnType<typeof device>;

  beforeEach(async () => {
    service = new Service();
    await service.write(toolbar(page('a'), bookmarklet, page('b')));
    phone = device(service);
  });

  it('survive its upload, where they were, without reaching its browser', async () => {
    await phone.join();
    phone.add(page('c'));

    expect(await phone.engine.sync()).toBe('pushed');

    expect(await service.read()).toEqual(toolbar(page('a'), bookmarklet, page('b'), page('c')));
    expect(urls(phone.browser.tree)).not.toContain(LET);
    expect(await phone.engine.sync()).toBe('idle');
    phone.add(page('d'));
    await phone.engine.sync();
    expect(await service.read()).toEqual(
      toolbar(page('a'), bookmarklet, page('b'), page('c'), page('d')),
    );
  });

  it('survive a three-way merge', async () => {
    await phone.join();
    phone.add(page('c'));
    await service.write(toolbar(page('a'), bookmarklet, page('b'), page('remote')));

    expect(await phone.engine.sync()).toBe('merged');

    expect(urls(await service.read()).sort()).toEqual(
      [LET, ...['a', 'b', 'c', 'remote'].map((name) => page(name).url!)].sort(),
    );
  });

  it.each(['push-only', 'forcePush', 'restore'] as const)('survive a %s upload', async (how) => {
    await phone.join();
    // A revision this device has never seen, with a bookmarklet it has no record of.
    const other = { title: 'Other', url: 'javascript:other()' };
    if (how !== 'restore') {
      await service.write(toolbar(page('a'), bookmarklet, other));
    }
    phone.add(page('c'));
    if (how === 'push-only') {
      await phone.set({ syncDirection: 'push-only' });
      expect(await phone.engine.sync()).toBe('pushed');
    } else if (how === 'forcePush') {
      await phone.engine.forcePush();
    } else {
      await phone.engine.restore(toolbar(page('restored')));
    }

    const kept = urls(await service.read());
    expect(kept).toContain(LET);
    expect(kept).toContain(how === 'restore' ? page('restored').url : other.url);
  });

  it('can still be deleted by a device that carries them', async () => {
    await phone.join();
    await service.write(toolbar(page('a'), page('b')));
    phone.add(page('c'));

    await phone.engine.sync();
    phone.add(page('d'));
    await phone.engine.sync();

    expect(urls(await service.read())).not.toContain(LET);
  });

  it('arrive when the option is turned on, even though the service has not changed', async () => {
    await phone.join();
    await phone.set({ syncBookmarklets: true });

    expect(await phone.engine.sync()).toBe('pulled');

    expect(stripIds(phone.browser.tree)).toEqual(toolbar(page('a'), bookmarklet, page('b')));
    expect(await phone.engine.sync()).toBe('idle');
  });

  it('are merged in, once, when it is turned on with local edits pending', async () => {
    await phone.join();
    phone.add(page('c'));
    phone.add(bookmarklet); // its own copy of the same one
    await phone.set({ syncBookmarklets: true });

    await expect(phone.engine.push()).rejects.toBeInstanceOf(SyncConflictError);
    expect(await phone.engine.sync()).toBe('merged');

    expect(urls(await service.read()).filter((url) => url === LET)).toHaveLength(1);
    expect(urls(await service.read())).toContain(page('c').url);
  });

  it('stay in the sync when the option is turned off again', async () => {
    await phone.set({ syncBookmarklets: true });
    await phone.join();
    expect(urls(phone.browser.tree)).toContain(LET);
    await phone.set({ syncBookmarklets: false });

    expect(await phone.engine.sync()).toBe('idle');
    phone.add(page('c'));
    expect(await phone.engine.sync()).toBe('pushed');
    phone.add(page('d'));
    await phone.engine.sync();

    expect(urls(await service.read()).filter((url) => url === LET)).toHaveLength(1);
    expect(urls(phone.browser.tree)).toContain(LET);
  });

  it('do not include its own, which stay off the service', async () => {
    await phone.join();
    phone.add({ title: 'Mine', url: 'javascript:mine()' });
    phone.add(page('c'));

    await phone.engine.sync();

    expect(urls(await service.read())).not.toContain('javascript:mine()');
    expect(urls(phone.browser.tree)).toContain('javascript:mine()');
  });

  describe('with state written before they were recorded', () => {
    beforeEach(async () => {
      await phone.join();
      await phone.area.remove('heldBackBookmarks');
    });

    it('survive an upload', async () => {
      phone.add(page('c'));
      expect(await phone.engine.sync()).toBe('pushed');
      expect(await service.read()).toEqual(toolbar(page('a'), bookmarklet, page('b'), page('c')));
    });

    it('arrive when the option is turned on', async () => {
      await phone.set({ syncBookmarklets: true });
      expect(await phone.engine.sync()).toBe('pulled');
      expect(urls(phone.browser.tree)).toContain(LET);
    });
  });

  it('does not refetch old state that already carried them', async () => {
    await phone.set({ syncBookmarklets: true });
    await phone.join();
    await phone.area.remove('heldBackBookmarks');

    expect(await phone.engine.sync()).toBe('idle');
    // Deleting it here is a real deletion, and has to reach the service.
    phone.browser.tree = toolbar(page('a'), page('b'));
    expect(await phone.engine.sync()).toBe('pushed');
    expect(urls(await service.read())).not.toContain(LET);
  });

  it.each([true, false])('survive the option changing to %s in the middle of a merge', async (on) => {
    await phone.set({ syncBookmarklets: !on });
    await phone.join();
    phone.add(page('c'));
    await service.write(toolbar(page('a'), bookmarklet, page('remote')));
    phone.browser.onWrite = async () => {
      await phone.set({ syncBookmarklets: on });
    };

    expect(await phone.engine.sync()).toBe('merged');
    phone.add(page('d'));
    await phone.engine.sync();

    expect(urls(await service.read()).filter((url) => url === LET)).toHaveLength(1);
  });

  it('survive a browser that refuses them although the option is on', async () => {
    const firefox = device(service, true);
    await firefox.set({ syncBookmarklets: true });
    await firefox.join();
    expect(await firefox.engine.sync()).toBe('idle');

    firefox.add(page('c'));
    expect(await firefox.engine.sync()).toBe('pushed');
    firefox.add(page('d'));
    await service.write([...(await service.read()), { title: BookmarkContainer.Other, children: [] }]);
    expect(await firefox.engine.sync()).toBe('merged');

    expect(urls(await service.read()).filter((url) => url === LET)).toHaveLength(1);
    expect(await firefox.engine.sync()).toBe('idle');
  });

  it('survive an interruption between the writes of the cache and the record', async () => {
    await phone.set({ syncBookmarklets: true });
    await phone.join();
    await phone.set({ syncBookmarklets: false });
    const set = phone.area.set.bind(phone.area);
    phone.area.set = async (key, value) => {
      if (key === 'heldBackBookmarks') {
        throw new Error('interrupted');
      }
      return set(key, value);
    };
    await expect(phone.engine.forcePull()).rejects.toThrow('interrupted');
    phone.area.set = set;

    phone.add(page('c'));
    await phone.engine.sync();

    expect(urls(await service.read()).filter((url) => url === LET)).toHaveLength(1);
  });

  it('stay inside their container when a restored tree does not have it', async () => {
    await service.write([{ title: BookmarkContainer.Menu, children: [bookmarklet] }]);
    await phone.join();

    await phone.engine.restore(toolbar(page('a')));

    expect(await service.read()).toEqual([
      ...toolbar(page('a')),
      { title: BookmarkContainer.Menu, children: [bookmarklet] },
    ]);
  });

  it('do not stop a force push from replacing an unreadable payload', async () => {
    await phone.join();
    service.payload = await encryptData('{not json', await getPasswordHash('pw', SYNC_ID));
    service.revision += 1;

    await phone.engine.forcePush();

    expect(urls(await service.read())).toContain(page('a').url);
  });
});
