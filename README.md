# MarkSync core

TypeScript library for encrypted bookmark sync: crypto, API client, bookmark model and
sync engine. It powers the MarkSync [extension](https://github.com/MarkSyncOrg/app-next)
and [web app](https://github.com/MarkSyncOrg/pwa), and is compatible with
[xBrowserSync](https://github.com/xbrowsersync/app) clients and services.

It uses no DOM or browser-extension APIs, so it also runs in Node.js 22 or later.

## Install

The package is on GitHub Packages, which needs a token with the `read:packages` scope even
for public packages.

```sh
npm config set @marksyncorg:registry https://npm.pkg.github.com
npm config set //npm.pkg.github.com/:_authToken YOUR_TOKEN
npm install @marksyncorg/core
```

## Read and decrypt a sync

```js
import {
  XbrowsersyncApi, getPasswordHash, decryptData, deserializeBookmarks, eachBookmark,
} from '@marksyncorg/core';

const [service, syncId, password] = process.argv.slice(2);

const { bookmarks } = await new XbrowsersyncApi(service).getSync(syncId);
const key = await getPasswordHash(password, syncId);
const tree = deserializeBookmarks(await decryptData(bookmarks, key));

eachBookmark(tree, (b) => {
  if (b.url) console.log(b.title, b.url);
});
```

## Sync your own bookmarks

Implement two interfaces and pass them to `SyncEngine`:

- `BookmarkProvider` reads and replaces the bookmarks in your app.
- `StorageArea` keeps the engine's state, **including the decryption key**, between runs.

```js
import { SyncEngine, SyncStore, MemoryStorageArea } from '@marksyncorg/core';

const engine = new SyncEngine({
  store: new SyncStore(new MemoryStorageArea()),
  provider, // your BookmarkProvider
  appVersion: '1.1.13',
});

const syncId = await engine.enableNewSync('http://localhost:8080', 'a long passphrase');
await engine.sync(); // pushes, pulls or merges, depending on what changed
```

Read [SECURITY.md](SECURITY.md) before you ship: rendering URLs safely and protecting the
storage area are the consuming application's job.

## API contract

[`openapi/xbrowsersync-api.yaml`](openapi/xbrowsersync-api.yaml) describes the HTTP API
(OpenAPI 3.1). The [MarkSync server](https://github.com/MarkSyncOrg/marksync-server)
implements it.

## Development

```sh
pnpm install
pnpm test
XBS_CONTRACT_URL=http://localhost:8080 pnpm test:contract   # against a running server
```

## License

[GPL-3.0-only](LICENSE).
