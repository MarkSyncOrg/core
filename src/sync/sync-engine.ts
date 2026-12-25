import { isValidSyncId, XbrowsersyncApi } from '../api/xbrowsersync-api.js';
import {
  assignIds,
  type Bookmark,
  canonicalizeBookmarks,
  deserializeBookmarks,
  serializeBookmarks,
} from '../bookmarks/bookmark.js';
import {
  restoreMissingContainers,
  restoreMissingSeparators,
} from '../bookmarks/restore.js';
import {
  acceptBookmarkTree,
  acceptBookmarkTreeWithReport,
  bookmarksMissingFrom,
  type BookmarkUrlPolicy,
  isSyncableBookmarkUrl,
  reinstateRemovedBookmarks,
  type SanitizeResult,
  sanitizeBookmarkTreeWithReport,
} from '../bookmarks/validate.js';
import { decryptData, encryptData, getPasswordHash } from '../crypto/crypto.js';
import {
  InvalidBookmarkDataError,
  InvalidCredentialsError,
  SyncConflictError,
  SyncDirectionError,
  SyncNotEnabledError,
  SyncNotFoundError,
  SyncNotUploadedError,
  UnexpectedResponseError,
} from '../errors.js';
import type { HeldBackBookmark, SyncDirection, SyncInfo, SyncStore } from '../storage/sync-store.js';
import type { BookmarkProvider } from './bookmark-provider.js';
import { threeWayMerge } from './merge.js';

/** The subset of the API client the engine uses (so tests can supply a fake). */
export type ApiClient = Pick<
  XbrowsersyncApi,
  'getInfo' | 'createSync' | 'getSync' | 'getLastUpdated' | 'updateSync'
>;

export type ApiFactory = (serviceUrl: string) => ApiClient;

export interface SyncEngineOptions {
  store: SyncStore;
  provider: BookmarkProvider;
  /** Sync data format version this client writes (sent on create/update). */
  appVersion: string;
  /** Override the API client factory (defaults to the real HTTP client). */
  createApi?: ApiFactory;
}

export interface SyncStatus {
  enabled: boolean;
  serviceUrl?: string;
  syncId?: string;
  lastUpdated?: string;
  /** Which way this device lets bookmarks flow (from settings, not from the service). */
  direction: SyncDirection;
}

/**
 * Result of a reconciling {@link SyncEngine.sync}:
 * - `idle` — nothing to do (no local edits, remote unchanged)
 * - `pushed` — local edits uploaded (remote was unchanged)
 * - `pulled` — remote changes applied locally (no local edits)
 * - `merged` — both sides changed; a three-way merge was applied locally and uploaded
 * - `skipped` — remote changed but this device is `push-only`, so nothing was applied
 * - `reverted` — local edits on a `pull-only` device were undone from the last-synced tree
 */
export type SyncOutcome = 'idle' | 'pushed' | 'pulled' | 'merged' | 'skipped' | 'reverted';

/**
 * Orchestrates bookmark synchronisation between the browser and an xBrowserSync
 * service. Uses full-tree push/pull: the entire bookmark tree is encrypted and
 * uploaded, or downloaded and applied. Change detection uses the `lastUpdated`
 * timestamp; a server-side change during push surfaces as a SyncConflictError.
 *
 * The `syncDirection` setting narrows which of those halves the device performs. A
 * `push-only` device never applies the service's tree, and a `pull-only` one never
 * uploads its own; the guards live here rather than in the callers so the direction
 * holds for background sync, bookmark-change pushes and the recovery actions alike.
 * Enabling a sync is the one place the direction shapes the operation instead of
 * forbidding it: `enableNewSync` always uploads, because a new sync has to be seeded from
 * something, while `enableExistingSync` uploads rather than applies on a `push-only`
 * device, so joining a sync cannot become the single overwrite the setting exists to
 * prevent.
 *
 * What this device will not carry (see `syncBookmarklets`) is excluded in both directions,
 * and excluded never means deleted. Its own such nodes stay in the browser, and the ones
 * the service holds are remembered as "held back" and put into every payload it uploads,
 * so a device with the option off, or a browser that refuses such nodes, cannot erase
 * another device's bookmarklets.
 *
 * The policy is read once per operation and passed down. Settings can change while one is
 * running, and an operation that sanitised its two sides differently would lose nodes.
 */
export class SyncEngine {
  private readonly store: SyncStore;
  private readonly provider: BookmarkProvider;
  private readonly appVersion: string;
  private readonly createApi: ApiFactory;

  constructor(options: SyncEngineOptions) {
    this.store = options.store;
    this.provider = options.provider;
    this.appVersion = options.appVersion;
    this.createApi = options.createApi ?? ((serviceUrl) => new XbrowsersyncApi(serviceUrl));
  }

  /**
   * Creates a brand-new sync from the browser's current bookmarks and enables sync.
   * Returns the generated sync ID (the user must save it to sync other devices).
   */
  async enableNewSync(serviceUrl: string, password: string): Promise<string> {
    const api = this.createApi(serviceUrl);
    await api.getInfo();

    const policy = await this.urlPolicy();
    const created = await api.createSync(this.appVersion);
    const passwordHash = await getPasswordHash(password, created.id);

    const info = { serviceUrl, syncId: created.id, passwordHash };
    const lastUpdated = await this.uploadLocal(api, info, policy, created.lastUpdated, {
      version: this.appVersion,
      heldBack: [],
    });

    await this.persist(info, created.version, lastUpdated);
    return created.id;
  }

  /**
   * Enables sync against an existing sync ID, downloading and applying its bookmarks.
   * Throws InvalidCredentialsError if the password cannot decrypt the data, and
   * SyncNotUploadedError if there is no data: nothing could then tell a wrong password,
   * and this device's first upload would make it the sync's own.
   *
   * A `push-only` device joins the other way round: it uploads its own tree instead of
   * applying the service's, because a device that is never allowed to receive must not
   * receive on the way in either — that first apply would be the one overwrite the
   * setting exists to prevent. The payload is still downloaded and decrypted first,
   * since that is what proves the password is right: joining with a wrong one and then
   * uploading would re-encrypt the sync under a key nobody else can read.
   */
  async enableExistingSync(serviceUrl: string, syncId: string, password: string): Promise<void> {
    if (!isValidSyncId(syncId)) {
      // Checked before the 250k-iteration key derivation so a typo fails fast, with a
      // message about the ID rather than an opaque lookup failure a round trip later.
      throw new SyncNotFoundError('Sync ID must be 32 lowercase hexadecimal characters');
    }
    const api = this.createApi(serviceUrl);
    await api.getInfo();

    const remote = await api.getSync(syncId);
    if (!remote.bookmarks) {
      throw new SyncNotUploadedError(
        'This sync has no bookmarks yet, so the password cannot be checked. ' +
          'Finish the first upload on the device that created it, or create a new sync',
      );
    }
    const policy = await this.urlPolicy();
    const passwordHash = await getPasswordHash(password, syncId);
    const info = { serviceUrl, syncId, passwordHash };
    const { bookmarks, removed } = await this.decryptBookmarks(
      remote.bookmarks,
      passwordHash,
      policy,
    );

    if ((await this.getDirection()) === 'push-only') {
      const lastUpdated = await this.uploadLocal(api, info, policy, remote.lastUpdated, {
        reference: bookmarks,
        heldBack: removed,
      });
      await this.persist(info, remote.version, lastUpdated);
      return;
    }

    await this.applyRemote(bookmarks, removed, policy);
    await this.persist(info, remote.version, remote.lastUpdated);
  }

  /**
   * Pulls remote bookmarks into the browser when the sync changed since the last pull.
   * Returns true when local bookmarks were updated. Local edits are not merged but replaced,
   * as they always were; {@link sync} is the operation that keeps both.
   */
  async pull(): Promise<boolean> {
    const { api, info, policy } = await this.requireSync();
    await this.requireDirection('pull');

    const remoteLastUpdated = await api.getLastUpdated(info.syncId);
    const localLastUpdated = await this.store.getLastUpdated();
    if (remoteLastUpdated === localLastUpdated && !(await this.hasNewlyAccepted(api, info, policy))) {
      return false;
    }
    await this.download(api, info, policy);
    return true;
  }

  /**
   * Pushes the browser's current bookmarks to the service. Throws SyncConflictError if
   * the remote sync changed since the last pull, or if it holds bookmarks this device has
   * only just started accepting; the caller should pull and retry.
   *
   * A `push-only` device uploads against the service's current timestamp instead, so it
   * never conflicts: it is the source, and pulling — the only way to resolve a conflict —
   * is exactly what it is not allowed to do.
   */
  async push(): Promise<void> {
    const { api, info, policy } = await this.requireSync();
    if ((await this.getDirection()) === 'two-way' && (await this.hasNewlyAccepted(api, info, policy))) {
      // Uploading now would read as "this device deleted them".
      throw new SyncConflictError('The sync holds bookmarks this device has not applied yet');
    }
    await this.pushLocal(policy);
  }

  /**
   * {@link push}, naming the tree that supplies what this browser cannot hold when that is
   * not the cached one (see {@link localBookmarks}).
   */
  private async pushLocal(
    policy: BookmarkUrlPolicy,
    reference?: readonly Bookmark[],
  ): Promise<void> {
    const { api, info } = await this.requireSync();
    await this.requireDirection('push');

    const lastUpdated =
      (await this.getDirection()) === 'push-only'
        ? await api.getLastUpdated(info.syncId)
        : await this.store.getLastUpdated();
    const newLastUpdated = await this.uploadLocal(api, info, policy, lastUpdated,
      { reference },
    );
    await this.store.setLastUpdated(newLastUpdated);
  }

  /**
   * Reconciles this device with the service, choosing the safe action automatically:
   * pushes when only local changed, pulls when only remote changed, and three-way
   * merges when both changed (so neither side's edits are lost). Returns what it did.
   *
   * The merge applies locally and uploads against the server timestamp we merged from;
   * if the server changed again in between, the upload raises SyncConflictError and the
   * caller should retry.
   */
  async sync(): Promise<SyncOutcome> {
    const { api, info, policy } = await this.requireSync();

    const remoteLastUpdated = await api.getLastUpdated(info.syncId);
    const localLastUpdated = await this.store.getLastUpdated();
    const direction = await this.getDirection();
    // A push-only device applies nothing, so what it newly accepts makes no difference.
    const remoteChanged =
      remoteLastUpdated !== localLastUpdated ||
      (direction !== 'push-only' && (await this.hasNewlyAccepted(api, info, policy)));
    const dirty = await this.isDirtyUnder(policy);

    if (direction === 'push-only') {
      return this.syncPushOnly(api, info, policy, remoteLastUpdated, remoteChanged, dirty);
    }
    if (direction === 'pull-only') {
      return this.syncPullOnly(api, info, policy, remoteChanged, dirty);
    }

    if (!remoteChanged) {
      if (!dirty) {
        return 'idle';
      }
      await this.pushLocal(policy);
      return 'pushed';
    }
    if (!dirty) {
      await this.download(api, info, policy);
      return 'pulled';
    }

    // Both sides changed: download remote, three-way merge against the cached base,
    // apply the result locally, then upload it against the timestamp we merged from.
    const remote = await api.getSync(info.syncId);
    await this.requirePayload(remote.bookmarks);
    const { bookmarks: remoteTree, removed } = await this.decryptBookmarks(
      remote.bookmarks,
      info.passwordHash,
      policy,
    );
    const base = await this.cachedBookmarks(policy);
    const local = await this.localBookmarks(policy);

    const merged = threeWayMerge(base, local, remoteTree);
    await this.writeLocal(merged, policy);
    const refused = await this.refusedFrom(merged, policy);
    const heldBack = [...removed, ...refused];
    // Until the upload succeeds, what this device shares with the service is the revision
    // it just merged in, not the merge itself. Caching the merge here would make a failed
    // upload look synced, and the next pull would erase the local edits it carries. Only
    // recorded once the browser holds the merge: any earlier, and an interruption would
    // make the remote's additions look like local deletions. So would caching a node the
    // browser refused.
    const refusedUrls = new Set(refused.map(({ bookmark }) => bookmark.url));
    const shared = withoutUrls(remoteTree, refusedUrls);
    await this.store.setCachedState(canonicalizeBookmarks(shared), heldBack);
    await this.store.setLastUpdated(remote.lastUpdated);
    const newLastUpdated = await this.uploadLocal(api, info, policy, remote.lastUpdated, {
      reference: merged,
      heldBack,
    });
    await this.store.setLastUpdated(newLastUpdated);
    return 'merged';
  }

  /**
   * Reconciles a `push-only` device: this browser owns the bookmarks and never takes
   * any from the service.
   *
   * When there are local edits they are uploaded against the service's *current*
   * timestamp, so the upload always wins rather than raising a conflict the device is
   * not allowed to resolve by pulling. When there are none, the remote change is simply
   * left alone.
   *
   * Note what is deliberately *not* done: the stored timestamp is never advanced to a
   * revision this device declined to apply. Doing so would leave the device believing it
   * held the service's state while it did not, and the lie would outlive the setting —
   * switched back to two-way, the device would report `idle` against a sync it has never
   * seen, and its next push would silently overwrite it. Leaving the timestamp behind
   * keeps `remoteChanged` true, so whatever direction it is switched to afterwards
   * reconciles from the last state the two sides genuinely shared.
   */
  private async syncPushOnly(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
    remoteLastUpdated: string,
    remoteChanged: boolean,
    dirty: boolean,
  ): Promise<SyncOutcome> {
    if (!dirty) {
      return remoteChanged ? 'skipped' : 'idle';
    }
    const newLastUpdated = await this.uploadLocal(api, info, policy, remoteLastUpdated,
    );
    await this.store.setLastUpdated(newLastUpdated);
    return 'pushed';
  }

  /**
   * Reconciles a `pull-only` device: this browser mirrors the service and never sends
   * it anything.
   *
   * A remote change is applied unconditionally. Local edits cannot block it the way
   * they do in two-way mode — they are never going to be uploaded, so merging them in
   * would only feed this browser's own state back into a tree that is supposed to be a
   * copy. For the same reason, local edits made while the remote sat still are undone
   * from the last-synced tree: leaving them would let the mirror drift silently until
   * the service happened to change again.
   */
  private async syncPullOnly(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
    remoteChanged: boolean,
    dirty: boolean,
  ): Promise<SyncOutcome> {
    if (remoteChanged) {
      await this.download(api, info, policy);
      return 'pulled';
    }
    if (!dirty) {
      return 'idle';
    }
    const heldBack = await this.heldBack(api, info, policy);
    await this.applyRemote(await this.cachedBookmarks(policy), heldBack, policy);
    return 'reverted';
  }

  /**
   * Conflict recovery: discards local bookmarks and replaces them with the server's
   * current state, ignoring the change-detection short-circuit that {@link pull} uses.
   * Use when a device is stuck in conflict and the server copy is the source of truth.
   */
  async forcePull(): Promise<void> {
    const { api, info, policy } = await this.requireSync();
    await this.requireDirection('pull');
    await this.download(api, info, policy);
  }

  /**
   * Conflict recovery: overwrites the server with this device's current bookmarks,
   * bypassing conflict detection by uploading against the server's latest timestamp.
   * Use when a device is stuck in conflict and the local copy is the source of truth, or
   * when the service has lost the sync's payload.
   */
  async forcePush(): Promise<void> {
    const { api, info, policy } = await this.requireSync();
    await this.requireDirection('push');
    const remoteLastUpdated = await api.getLastUpdated(info.syncId);
    const heldBack = await this.heldBackAt(api, info, policy, remoteLastUpdated, true);
    const newLastUpdated = await this.uploadLocal(api, info, policy, remoteLastUpdated, {
      heldBack,
    });
    await this.store.setLastUpdated(newLastUpdated);
  }

  /**
   * Replaces the browser's bookmarks with a restored tree (e.g. from a backup file) and,
   * when sync is enabled, uploads it so the server converges on the restored state. If the
   * upload fails the restored tree stays in the browser as an un-pushed local edit, which
   * the next sync reconciles. Callers must serialise this against other sync work.
   *
   * Unlike a pull, this replaces the local tree wholesale: nodes this device will not
   * carry (see `syncBookmarklets`) are not preserved, because the user asked for these
   * bookmarks and not the current ones.
   * Bookmarklets the *service* holds and this device does not carry are kept there.
   * Use `acceptBookmarkTreeWithReport` on the backup if you want to tell them what the
   * restored file itself lost to sanitisation.
   *
   * On a `pull-only` device the restore stays local: the tree is applied and cached, but
   * not uploaded, since that device never sends anything to the service. It is a mirror
   * again as soon as the service next changes.
   */
  async restore(bookmarks: Bookmark[]): Promise<void> {
    // Restored trees usually come from a backup file, so validate here too rather than
    // trusting the caller to have done it.
    const policy = await this.urlPolicy();
    const restored = acceptBookmarkTree(bookmarks, policy);
    if (await this.store.isSyncEnabled()) {
      if ((await this.getDirection()) === 'pull-only') {
        const { api, info } = await this.requireSync();
        const heldBack = await this.heldBack(api, info, policy);
        await this.applyRemote(restored, heldBack, policy, false);
        return;
      }
      // The upload refreshes the cache, and only if it succeeds: until then the restored
      // tree is an un-pushed local edit, and has to read as one to be retried.
      await this.writeLocal(restored, policy, false);
      await this.pushLocal(policy, restored);
    } else {
      await this.provider.setBookmarks(restored);
    }
  }

  /**
   * Whether the browser's bookmarks differ from the last-synced (cached) tree, i.e.
   * there are local edits not yet pushed. Used to avoid overwriting them on auto-pull.
   */
  async isDirty(): Promise<boolean> {
    return this.isDirtyUnder(await this.urlPolicy());
  }

  private async isDirtyUnder(policy: BookmarkUrlPolicy): Promise<boolean> {
    if ((await this.store.getCachedBookmarks()) === undefined) {
      return false;
    }
    // Both sides under today's policy: turning bookmarklets off is not a local edit.
    const cached = await this.cachedBookmarks(policy);
    const current = canonicalizeBookmarks(await this.localBookmarks(policy, cached));
    return current !== canonicalizeBookmarks(cached);
  }

  /** Disables sync and clears all persisted sync state (browser bookmarks are kept). */
  async disable(): Promise<void> {
    await this.store.clear();
  }

  /** Returns the current sync status for display. */
  async getStatus(): Promise<SyncStatus> {
    const [info, enabled, lastUpdated, direction] = await Promise.all([
      this.store.getSyncInfo(),
      this.store.isSyncEnabled(),
      this.store.getLastUpdated(),
      this.getDirection(),
    ]);
    return {
      enabled,
      serviceUrl: info?.serviceUrl,
      syncId: info?.syncId,
      lastUpdated,
      direction,
    };
  }

  /** The configured direction for this device (defaults to two-way). */
  private async getDirection(): Promise<SyncDirection> {
    return (await this.store.getSettings()).syncDirection;
  }

  /**
   * What this device is willing to carry, from settings.
   *
   * Read at the start of every operation rather than cached, so turning bookmarklets on or
   * off takes effect on the next sync instead of the next restart, and never in the middle
   * of one: both sides of every comparison have to go through the same value.
   */
  private async urlPolicy(): Promise<BookmarkUrlPolicy> {
    return { allowBookmarklets: (await this.store.getSettings()).syncBookmarklets };
  }

  /**
   * Throws unless this device is allowed to move bookmarks the given way. The message
   * names the setting, because the only fix is for the user to change it.
   */
  private async requireDirection(way: 'push' | 'pull'): Promise<void> {
    const direction = await this.getDirection();
    if (way === 'push' && direction === 'pull-only') {
      throw new SyncDirectionError(
        'This device is set to receive changes only, so it cannot send bookmarks to the service',
      );
    }
    if (way === 'pull' && direction === 'push-only') {
      throw new SyncDirectionError(
        'This device is set to send changes only, so it cannot apply bookmarks from the service',
      );
    }
  }

  private async requireSync(): Promise<{
    api: ApiClient;
    info: SyncInfo;
    policy: BookmarkUrlPolicy;
  }> {
    const info = await this.store.getSyncInfo();
    if (!info || !(await this.store.isSyncEnabled())) {
      throw new SyncNotEnabledError();
    }
    return { api: this.createApi(info.serviceUrl), info, policy: await this.urlPolicy() };
  }

  /**
   * The browser's current bookmarks, validated, stripped of the nodes this device will
   * not carry, and with the containers this device cannot hold carried over from
   * `reference`.
   *
   * Every read of the local tree goes through here so the same policy applies to both
   * sides of a comparison. Sanitising only the remote tree would leave local and cached
   * permanently unequal, and {@link isDirty} compares them — the tree would look edited
   * on every check and sync in a loop. Restoring what the browser cannot hold is the
   * same argument one level up: a browser with no bookmarks menu reads a tree with no
   * `[xbs] Menu`, and one with no separators reads a tree with none of those, and
   * without this either would look edited against every tree a browser that has them
   * wrote — then delete them from the sync on its next upload (see ../bookmarks/restore).
   *
   * Separators are restored only where the provider says this browser cannot hold one.
   * Where it can, its tree is the truth: restoring into it would put back the separator
   * the user just deleted, on the very next read.
   *
   * `reference` is the tree the sync last held; it defaults to the cached one, and
   * callers that have just applied a remote tree pass that instead, since the cache is
   * about to be replaced by whatever this returns.
   */
  private async localBookmarks(
    policy: BookmarkUrlPolicy,
    reference?: readonly Bookmark[],
  ): Promise<Bookmark[]> {
    const local = (await this.readLocal(policy)).bookmarks;
    const from = reference ?? (await this.cachedBookmarks(policy));
    const restored = restoreMissingContainers(local, from);
    return (this.provider.holdsSeparators ?? true)
      ? restored
      : restoreMissingSeparators(restored, from);
  }

  /**
   * The last-synced tree, under the given policy: `removed` is non-empty when the user
   * turned bookmarklets off since it was cached. Empty when nothing has been synced yet.
   */
  private async readCached(policy: BookmarkUrlPolicy): Promise<SanitizeResult> {
    const cached = await this.store.getCachedBookmarks();
    return cached
      ? sanitizeBookmarkTreeWithReport(deserializeBookmarks(cached), policy)
      : { bookmarks: [], removed: [] };
  }

  private async cachedBookmarks(policy: BookmarkUrlPolicy): Promise<Bookmark[]> {
    return (await this.readCached(policy)).bookmarks;
  }

  /**
   * The nodes of the last-synced revision that this device does not have, from the store,
   * or worked out against the service when the store does not know (see
   * `SyncStore.getHeldBackBookmarks`). Undefined when the service has moved on since.
   */
  private async recordedHeldBack(
    api: ApiClient,
    info: SyncInfo,
    overwriting = false,
  ): Promise<HeldBackBookmark[] | undefined> {
    const recorded = await this.store.getHeldBackBookmarks();
    if (recorded) {
      return recorded;
    }
    const remote = await api.getSync(info.syncId);
    if (remote.lastUpdated !== (await this.store.getLastUpdated())) {
      return undefined;
    }
    if (!overwriting) {
      await this.requirePayload(remote.bookmarks);
    }
    const tree = await this.readableRemote(remote.bookmarks, info.passwordHash);
    const { bookmarks: cached } = await this.readCached({ allowBookmarklets: true });
    const heldBack = bookmarksMissingFrom(tree, cached);
    await this.store.setHeldBackBookmarks(heldBack);
    return heldBack;
  }

  /**
   * {@link recordedHeldBack}, plus what this device applied before the user turned
   * bookmarklets off. Empty when the service has moved on: the next download records anew,
   * and an upload in between conflicts.
   */
  private async heldBack(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
    overwriting = false,
  ): Promise<HeldBackBookmark[]> {
    const recorded = (await this.recordedHeldBack(api, info, overwriting)) ?? [];
    return [...recorded, ...(await this.readCached(policy)).removed];
  }

  /**
   * Whether the last-synced revision holds nodes this device did not apply but would now,
   * because the user turned bookmarklets on. The service's timestamp has not moved, so
   * without this check the device would report `idle`, and its next upload would delete them.
   */
  private async hasNewlyAccepted(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
  ): Promise<boolean> {
    if (!policy.allowBookmarklets) {
      return false;
    }
    const recorded = await this.recordedHeldBack(api, info);
    return (
      recorded === undefined ||
      recorded.some(
        ({ bookmark, refused }) => !refused && isSyncableBookmarkUrl(bookmark.url, policy),
      )
    );
  }

  /**
   * The nodes an upload against `lastUpdated` has to carry for the devices that do have
   * them. Read from the service when that is not the revision this device last saw (a
   * `push-only` upload, a force push), since the record describes another one. The record
   * is still the best there is when the service has lost its payload.
   *
   * @param overwriting pass true to go on when neither knows, which is for the user to
   * decide: other devices' bookmarklets may then be lost.
   */
  private async heldBackAt(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
    lastUpdated: string | undefined,
    overwriting = false,
  ): Promise<HeldBackBookmark[]> {
    if (lastUpdated === (await this.store.getLastUpdated())) {
      return this.heldBack(api, info, policy, overwriting);
    }
    const known = await this.store.getHeldBackBookmarks();
    const recorded = known ?? [];
    const refusedUrls = new Set(
      recorded.filter(({ refused }) => refused).map(({ bookmark }) => bookmark.url),
    );
    const remote = await api.getSync(info.syncId);
    if (!remote.bookmarks) {
      if (!known && !overwriting) {
        await this.requirePayload(remote.bookmarks);
      }
      return [...recorded, ...(await this.readCached(policy)).removed];
    }
    const tree = await this.readableRemote(remote.bookmarks, info.passwordHash);
    return sanitizeBookmarkTreeWithReport(tree).removed.map((node) =>
      refusedUrls.has(node.bookmark.url) ? { ...node, refused: true } : node,
    );
  }

  /**
   * The whole of a remote tree, or an empty one if it cannot be read: there is nothing to
   * preserve then, and overwriting it is what a force push is for.
   */
  private async readableRemote(encrypted: string, passwordHash: string): Promise<Bookmark[]> {
    try {
      return await this.decryptTree(encrypted, passwordHash);
    } catch (err) {
      if (err instanceof InvalidCredentialsError || err instanceof InvalidBookmarkDataError) {
        return [];
      }
      throw err;
    }
  }

  /** The nodes of a tree just written to the browser that the browser did not keep. */
  private async refusedFrom(
    written: Bookmark[],
    policy: BookmarkUrlPolicy,
  ): Promise<HeldBackBookmark[]> {
    const kept = await this.localBookmarks(policy, written);
    return bookmarksMissingFrom(written, kept).map((node) => ({ ...node, refused: true }));
  }

  /**
   * The browser's current bookmarks, split into the tree the sync works with and the
   * nodes held back from it (bookmarklets, unless the user opted in; anything whose URL
   * is not absolute). {@link applyRemote} needs the second half: those nodes exist only
   * in the browser, so a destructive write has to put them back.
   */
  private async readLocal(policy: BookmarkUrlPolicy): Promise<SanitizeResult> {
    return acceptBookmarkTreeWithReport(await this.provider.getBookmarks(), policy);
  }

  /**
   * Encrypts and uploads the browser's current bookmarks, updating the cache.
   *
   * The nodes held back from this device go into the payload but not into the cache, which
   * keeps mirroring what the device itself carries. Ones the policy accepts by now are left
   * out: the callers that get here with any are replacing the service's tree on purpose.
   */
  private async uploadLocal(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
    lastUpdated: string | undefined,
    {
      version,
      reference,
      heldBack,
    }: {
      version?: string;
      reference?: readonly Bookmark[];
      heldBack?: readonly HeldBackBookmark[];
    } = {},
  ): Promise<string> {
    const known = heldBack ?? (await this.heldBackAt(api, info, policy, lastUpdated));
    const carried = known.filter(
      ({ bookmark, refused }) => refused || !isSyncableBookmarkUrl(bookmark.url, policy),
    );
    const local = await this.localBookmarks(policy, reference);
    const payload = assignIds(reinstateRemovedBookmarks(local, carried));
    const encrypted = await encryptData(serializeBookmarks(payload), info.passwordHash);
    const newLastUpdated = await api.updateSync(info.syncId, encrypted, lastUpdated, version);
    await this.store.setCachedState(canonicalizeBookmarks(local), carried);
    return newLastUpdated;
  }

  /**
   * Replaces the browser's bookmarks, leaving the cache alone.
   *
   * `setBookmarks` is a destructive full-tree write and the tree being written has been
   * sanitised, so a bookmarklet the user keeps in the browser would be erased by it — the
   * sync excludes such nodes, which is not the same as deleting them. They are put back
   * before the write, at the position they held locally. With the `syncBookmarklets`
   * setting on nothing is excluded in the first place, so there is nothing to put back
   * and the merge decides their fate like any other node's.
   *
   * @param preserveLocalUnsafe pass false for a restore, where replacing the whole local
   * tree — bookmarklets included — is what the user asked for.
   */
  private async writeLocal(
    bookmarks: Bookmark[],
    policy: BookmarkUrlPolicy,
    preserveLocalUnsafe = true,
  ): Promise<void> {
    let local = bookmarks;
    if (preserveLocalUnsafe) {
      const { removed } = await this.readLocal(policy);
      local = reinstateRemovedBookmarks(bookmarks, removed);
    }
    await this.provider.setBookmarks(local);
  }

  /**
   * Applies a remote tree to the browser and refreshes the cache. Only for a tree the
   * service already holds (or, on a `pull-only` device, will never be sent): caching one
   * that still has to be uploaded would hide it from {@link isDirty} if the upload failed.
   *
   * The cache stores the tree *without* the nodes {@link writeLocal} put back, so it still
   * mirrors what the service holds and {@link isDirty} keeps comparing two sanitised trees.
   *
   * What is cached is the tree the browser turns out to be holding afterwards, re-read
   * through the provider — not the tree we asked it to hold. The two are not always the
   * same: a browser silently drops what it cannot represent (Chromium has no separators),
   * and it writes nothing at all for a container it has no root for. Caching the intent
   * instead would leave the device dirty the instant a pull finished, so it would push
   * that difference straight back and pull it in again on the next pass, forever.
   */
  private async applyRemote(
    bookmarks: Bookmark[],
    heldBack: readonly HeldBackBookmark[],
    policy: BookmarkUrlPolicy,
    preserveLocalUnsafe = true,
  ): Promise<void> {
    await this.writeLocal(bookmarks, policy, preserveLocalUnsafe);
    const applied = await this.localBookmarks(policy, bookmarks);
    const refused = await this.refusedFrom(bookmarks, policy);
    await this.store.setCachedState(canonicalizeBookmarks(applied), [...heldBack, ...refused]);
  }

  /** Downloads the service's current revision and applies it, whatever this device holds. */
  private async download(
    api: ApiClient,
    info: SyncInfo,
    policy: BookmarkUrlPolicy,
  ): Promise<void> {
    const remote = await api.getSync(info.syncId);
    await this.requirePayload(remote.bookmarks);
    const { bookmarks, removed } = await this.decryptBookmarks(
      remote.bookmarks,
      info.passwordHash,
      policy,
    );
    await this.applyRemote(bookmarks, removed, policy);
    await this.store.setLastUpdated(remote.lastUpdated);
  }

  /**
   * Throws if the service sent no payload for a sync that has had one. Every client uploads
   * an encrypted tree, even when it holds no bookmarks, so this is a fault of the service
   * and not a deletion: applying it would erase this device's bookmarks. Only a device that
   * joined a sync before its first upload, as earlier versions allowed, may still see it.
   */
  private async requirePayload(encrypted: string): Promise<void> {
    if (encrypted) {
      return;
    }
    const cached = await this.store.getCachedBookmarks();
    const heldBack = await this.store.getHeldBackBookmarks();
    if (cached === undefined || deserializeBookmarks(cached).length > 0 || heldBack?.length) {
      throw new UnexpectedResponseError(
        'The service returned no data for this sync, so nothing was changed on this device',
      );
    }
  }

  /** Decrypts a payload, split into what this device carries and what it holds back. */
  private async decryptBookmarks(
    encrypted: string,
    passwordHash: string,
    policy: BookmarkUrlPolicy,
  ): Promise<SanitizeResult> {
    return sanitizeBookmarkTreeWithReport(await this.decryptTree(encrypted, passwordHash), policy);
  }

  private async decryptTree(encrypted: string, passwordHash: string): Promise<Bookmark[]> {
    let json: string;
    try {
      json = await decryptData(encrypted, passwordHash);
    } catch {
      throw new InvalidCredentialsError();
    }
    // Validation failures stay outside the catch above: a malformed tree is not a wrong
    // password, and reporting it as one would send users chasing their credentials.
    return json ? deserializeBookmarks(json) : [];
  }

  private async persist(info: SyncInfo, version: string, lastUpdated: string): Promise<void> {
    await this.store.setSyncInfo(info);
    await this.store.setSyncVersion(version);
    await this.store.setLastUpdated(lastUpdated);
    await this.store.setSyncEnabled(true);
  }
}

/** A copy of the tree without the nodes that have one of the given URLs. */
function withoutUrls(nodes: Bookmark[], urls: ReadonlySet<string | undefined>): Bookmark[] {
  return nodes
    .filter((node) => node.url === undefined || !urls.has(node.url))
    .map((node) =>
      node.children ? { ...node, children: withoutUrls(node.children, urls) } : node,
    );
}
