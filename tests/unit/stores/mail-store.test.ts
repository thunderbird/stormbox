/**
 * Unit tests for the mail-store. The store talks to a Repository via a
 * MessagePort in production; we inject a fake Repository through the
 * useRepository test seam so these tests run without a SharedWorker
 * or wa-sqlite engine.
 *
 * The fake repo is deliberately scripted (per-call responses) so each
 * test can express exactly the cache shape the bug under test
 * required:
 *   - sparse query_view_items (partial cache)
 *   - shrunk query_views.total after a peer-side delete
 *   - rapid folder switches that race their initial loads
 */

import {
  describe, it, expect, beforeEach, afterEach, vi,
} from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

import { useMailStore } from '../../../src/stores/mail-store';
import { useAuthStore } from '../../../src/stores/auth-store';
import { useSettingsStore } from '../../../src/stores/settings-store';
import {
  __setRepositoryForTests,
  __resetRepositoryForTests,
} from '../../../src/composables/useRepository';
import { DB_RPC, TABLE_FAMILIES } from '../../../src/db/protocol';
import { MUTATION_TYPE } from '../../../src/constants/states';
import { bootTestEngine } from '../../../src/db/bootstrap-memory';
import { makeHandlers } from '../../../src/db/handlers';
import { OutboxRunner } from '../../../src/sync/backends/jmap/outbox-runner';

function makeFolder(id, overrides = {}) {
  return {
    id,
    account_id: 1,
    remote_id: `mb-${id}`,
    name: `Folder ${id}`,
    role: id === 1 ? 'inbox' : null,
    sort_order: 0,
    parent_id: null,
    is_deleted: 0,
    total_emails: 0,
    unread_emails: 0,
    total_threads: 0,
    unread_threads: 0,
    index_total: undefined,
    index_covered: undefined,
    index_percent: undefined,
    ...overrides,
  };
}

function makeRow(id, overrides = {}) {
  return {
    id,
    remote_id: `e-${id}`,
    subject: `Subject ${id}`,
    preview: `preview ${id}`,
    from_text: `Sender ${id} <s${id}@example.com>`,
    to_text: 'me@example.com',
    received_at: 1_700_000_000_000 + id,
    keywords_json: '{}',
    is_seen: 1,
    is_flagged: 0,
    is_answered: 0,
    is_draft: 0,
    has_attachment: 0,
    body_fetched_at: null,
    ...overrides,
  };
}

/**
 * Build a programmable fake Repository. Tests script the per-folder
 * view via setView(folderId, { rows, total }) and can override any
 * individual method with stubs to assert call ordering / side
 * effects.
 *
 * Notably, listMessagesForView returns rows whose "position" falls in
 * [offset, offset+limit). To simulate a sparse query_view_items (the
 * bug 1 case) the test sets rows.length < total — listMessagesForView
 * then returns fewer rows than `limit`, mimicking the real
 * positional read.
 */
function makeRepo(): any {
  const listeners = new Set<(tables: string[]) => void>();
  const views = new Map<number, any>();
  const calls: Record<string, number> = {
    listMessagesForView: 0,
    checkFolderViewConsistency: 0,
    ensureFolderWindow: 0,
    queryViewProgress: 0,
    ensureMessageBodies: 0,
    getMessageBodyForDisplay: 0,
    ensureFolderTree: 0,
  };
  let folders = [];

  const repo = {
    _calls: calls,
    _views: views,
    setFolders(list) { folders = list; },
    setView(folderId, view) {
      // view: { rows: [{ id, ... }, ...], total, folderRows? }
      // folderRows simulates a folder_messages projection that may
      // disagree with the canonical mailbox-window query view rows.
      views.set(folderId, view);
    },
    triggerBroadcast(tables) {
      for (const listener of listeners) listener(tables);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async listAccounts() {
      // Single primary account matching authStore.accountId = 1 in
      // attachStore; multi-account tests override this stub.
      return [{ id: 1, is_primary: 1, is_personal: 1, server_origin: 'https://mail.example.com' }];
    },

    async listFolders() {
      return folders;
    },

    async listMessagesForView({ folderId, offset, limit }) {
      calls.listMessagesForView += 1;
      const view = views.get(folderId);
      if (!view) return [];
      const slice = (view.rows ?? [])
        .slice(offset, offset + limit);
      if (view.returnPlaceholders) return slice;
      return slice.filter((r) => r !== undefined && r !== null);
    },

    // Tag views read every seeded folder view's rows by keyword; tests
    // seed keywords_json on rows.
    _keywordRows(keyword) {
      const out = [];
      const excluded = new Set([...views].flatMap(([folderId, view]) => (
        ['trash', 'junk'].includes(folders.find((folder) => folder.id === folderId)?.role)
          ? (view.rows ?? []).filter(Boolean).map((row) => row.id) : []
      )));
      const seen = new Set();
      for (const [folderId, view] of views) {
        for (const row of view.rows ?? []) {
          if (!row || excluded.has(row.id) || seen.has(row.id)) continue;
          seen.add(row.id);
          const keywords = JSON.parse(row.keywords_json ?? '{}');
          if (keywords[keyword] === true) out.push({ ...row, source_folder_id: folderId });
        }
      }
      return out.sort((a, b) => Number(b.received_at) - Number(a.received_at));
    },
    async listMessagesForKeyword({ keyword, offset = 0, limit = 500 }) {
      calls.listMessagesForKeyword = (calls.listMessagesForKeyword ?? 0) + 1;
      return repo._keywordRows(keyword).slice(offset, offset + limit);
    },
    async countMessagesForKeyword({ keyword }) {
      return repo._keywordRows(keyword).length;
    },
    async listMessageKeywords(_accountIds, { forTagView = false } = {}) {
      const counts = new Map();
      for (const view of views.values()) {
        for (const row of view.rows ?? []) {
          if (!row) continue;
          for (const [keyword, on] of Object.entries(JSON.parse(row.keywords_json ?? '{}'))) {
            if (on === true) counts.set(keyword, forTagView ? repo._keywordRows(keyword).length : (counts.get(keyword) ?? 0) + 1);
          }
        }
      }
      return [...counts].filter(([, count]) => count > 0).map(([keyword, count]) => ({ keyword, count }));
    },

    async checkFolderViewConsistency({ folderId }) {
      calls.checkFolderViewConsistency += 1;
      const view = views.get(folderId);
      if (!view) {
        return {
          queryViewExists: false,
          queryViewTotal: 0,
          queryViewCovered: 0,
          queryViewMaterialized: 0,
          queryViewStale: false,
          membershipTotal: 0,
          membershipUnread: 0,
        };
      }
      const queryRows = (view.rows ?? []).filter((r) => r !== undefined && r !== null);
      const folderRows = (view.folderRows ?? view.rows ?? [])
        .filter((row) => row?.id != null);
      return {
        queryViewExists: true,
        queryViewTotal: Number(view.total ?? queryRows.length),
        queryViewCovered: queryRows.length,
        queryViewMaterialized: queryRows.length,
        queryViewStale: view.stale === true || Number(view.stale ?? 0) === 1,
        membershipTotal: folderRows.length,
        membershipUnread: folderRows.filter((row) => Number(row.is_seen) === 0).length,
      };
    },

    async queryViewProgress({ folderId }) {
      calls.queryViewProgress += 1;
      const view = views.get(folderId);
      if (!view) return { total: 0, covered: 0, percent: 0 };
      return {
        total: Number(view.total ?? (view.rows?.length ?? 0)),
        covered: view.rows?.length ?? 0,
        stale: view.stale === true || Number(view.stale ?? 0) === 1,
        percent: 100,
      };
    },

    async ensureFolderWindow(_accountId, folderId, { offset = 0, limit = 100 } = {}) {
      calls.ensureFolderWindow += 1;
      const view = views.get(folderId);
      if (!view) return { total: 0, fetched: 0 };
      // Simulate the server populating any missing positions inside
      // the requested window. Tests can override what
      // ensureFolderWindow "delivers" by calling setView after
      // observing the call count.
      if (typeof view.onEnsureWindow === 'function') {
        view.onEnsureWindow({ offset, limit });
      }
      view.stale = false;
      return { total: view.total ?? view.rows?.length ?? 0, fetched: 0 };
    },

    async ensureMessageBodies() {
      calls.ensureMessageBodies += 1;
      return { fetched: 0 };
    },

    async getMessageBodyForDisplay(_accountId, messageId) {
      calls.getMessageBodyForDisplay += 1;
      return {
        text: `body-${messageId}`,
        html: '',
        attachments: [],
      };
    },

    async ensureFolderTree() {
      calls.ensureFolderTree += 1;
      return { count: folders.length };
    },

    // Note: insertPendingMutation / runMutation / drainOutbox are not
    // mocked here. Cache-mutation flows (delete, move, setKeywords) are
    // covered end-to-end in tests/unit/sync/*.test.js using a real
    // bootTestEngine + the JMAP MockTransport, where the assertions
    // can read folder_messages and query_view_items directly. The
    // store tests only exercise the cache-consuming side.
    async insertPendingMutation() { return { id: 1 }; },
    async drainOutbox() { return { attempted: 0, succeeded: 0, failed: 0 }; },
    async runMutation() { return { attempted: 1, succeeded: 1, failed: 0 }; },
    async replaceMessageKeywords() { return undefined; },
    async replaceMessageKeywordsMany() { return { ok: true, applied: 0 }; },
    async resetViewForFolder(_accountId, folderId) {
      calls.resetViewForFolder = (calls.resetViewForFolder ?? 0) + 1;
      const view = views.get(folderId);
      if (view) {
        view.rows = [];
        view.total = 0;
      }
      return { deleted: 1 };
    },
    // Repository helpers the mail-store hits for mutation flows.
    // The store-only tests treat every id as present so the
    // destroyMessages / moveMessages flow is not short-circuited.
    async filterExistingMessageIds(_accountId, ids, { excludeScheduled = false } = {}) {
      const byId = new Map(
        [...views.values()]
          .flatMap((view) => view.rows ?? [])
          .filter((row) => row?.id != null)
          .map((row) => [Number(row.id), row]),
      );
      return (ids ?? [])
        .map(Number)
        .filter((id) =>
          Number.isFinite(id)
          && (!excludeScheduled || byId.get(id)?.scheduled_undo_status !== 'pending'));
    },
    async getPendingMutationError() { return null; },
  };
  return repo;
}

async function setupStore({ folders, views }: { folders?: any[]; views?: Record<number | string, any> } = {}) {
  setActivePinia(createPinia());
  const authStore = useAuthStore();
  authStore.accountId = 1;
  const repo = makeRepo();
  if (folders) repo.setFolders(folders);
  if (views) {
    for (const [folderId, view] of Object.entries(views)) {
      repo.setView(Number(folderId), view);
    }
  }
  __setRepositoryForTests(repo);
  const mailStore = useMailStore();
  await mailStore.attach();
  // attach() kicks off refreshFolders + the immediate accountId
  // watcher; wait a tick for the async chain to settle so tests
  // can read folders.length etc.
  await flush();
  return { mailStore, authStore, repo };
}

/**
 * Drain Vue's microtask + watcher queue. Several mail-store actions
 * fire reactive chains (watch on currentFolder.total_emails, the
 * post-broadcast refresh, etc.) that need multiple awaits to settle.
 */
async function flush(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await nextTick();
    await Promise.resolve();
  }
}

/**
 * Macrotask-aware variant. drainBodyPrefetchQueue yields between
 * batches via `setTimeout(resolve, 0)` so the worker can interleave
 * metadata reads with body fetches; that's a macrotask, not a
 * microtask, so a plain flush() only sees up to the first batch.
 * Use this in tests that observe sequences of body fetch batches
 * or that hang state on bodyPrefetchRunning settling.
 */
async function flushWithTimers(count = 6) {
  for (let i = 0; i < count; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

afterEach(() => {
  __resetRepositoryForTests();
});

describe('selectFolder', () => {
  it('updates currentFolderId synchronously so the FolderTree highlight tracks the click', async () => {
    const { mailStore } = await setupStore({
      folders: [makeFolder(1), makeFolder(2)],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(2)], total: 1 },
      },
    });
    expect(mailStore.currentFolderId).toBe(1); // auto-picked inbox

    mailStore.selectFolder(2);
    // No await: the assignment must be visible in the same tick so
    // FolderTree's highlight and MessageList's binding stay in sync
    // with the user's click.
    expect(mailStore.currentFolderId).toBe(2);
    expect(mailStore.currentFolder?.id).toBe(2);
  });

  it('does not block one folder load on another (per-folder pageInflight)', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 1 })],
      views: {
        1: { rows: [makeRow(10)], total: 1 },
        2: { rows: [makeRow(20)], total: 1 },
      },
    });
    // Inbox (id=1) is auto-picked on attach. Flip to folder 2
    // immediately and then back to 1; both should end up with
    // their own loaded rows, with no shared inflight returning the
    // wrong folder's promise.
    mailStore.selectFolder(2);
    mailStore.selectFolder(1);
    await flush();
    expect(mailStore.currentFolderId).toBe(1);
    expect(mailStore.messages.map((m) => m.id)).toEqual([10]);

    mailStore.selectFolder(2);
    await flush();
    expect(mailStore.currentFolderId).toBe(2);
    expect(mailStore.messages.map((m) => m.id)).toEqual([20]);
    expect(mailStore.isLoading).toBe(false);
    // Sanity: each folder triggered at least one cache read.
    expect(repo._calls.listMessagesForView).toBeGreaterThanOrEqual(2);
  });

  it('does not clobber state.total downward when revisiting a folder', async () => {
    // Folder claims total_emails = 4 (stale Mailbox count) but the
    // JMAP query view authoritatively has 1 row. After the first
    // visit corrects state.total to 1, leaving the folder and
    // returning must not reset it to the stale 4.
    const folder = makeFolder(1, { total_emails: 4 });
    const serverTotal = 1;
    const view = {
      rows: [makeRow(1)],
      get total() { return serverTotal; },
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    // Initial load corrects the total from query_views. The cached
    // query view is authoritative here; the store must not keep the
    // stale Mailbox total.
    await flush();
    expect(mailStore.totalForFolder).toBe(1);

    // Navigate away and back. Revisit must preserve the corrected
    // total instead of reading the still-stale folder.total_emails.
    mailStore.selectFolder(null);
    await flush();
    mailStore.selectFolder(1);
    await flush();
    expect(mailStore.totalForFolder).toBe(1);
  });

  it('persists per-folder scroll position so revisiting restores the previous offset (R-2.6)', async () => {
    const { mailStore } = await setupStore({
      folders: [makeFolder(1), makeFolder(2)],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(2)], total: 1 },
      },
    });

    // Default scroll for an untouched folder is 0.
    expect(mailStore.getScrollTop(1)).toBe(0);

    // Scroll the auto-picked Inbox, then navigate to folder 2 and
    // record a different offset there.
    mailStore.setScrollTop(1, 480);
    mailStore.selectFolder(2);
    await flush();
    mailStore.setScrollTop(2, 120);

    // Each folder remembers its own offset independently.
    expect(mailStore.getScrollTop(1)).toBe(480);
    expect(mailStore.getScrollTop(2)).toBe(120);

    // Returning to the first folder must surface the stored offset
    // (MessageList re-applies it after the new folder's rows mount).
    mailStore.selectFolder(1);
    await flush();
    expect(mailStore.getScrollTop(1)).toBe(480);
  });

});

describe('folder view drift detection', () => {
  it('detects drift when folder_messages knows more rows than query_views.total and rebuilds the canonical view', async () => {
    // The Inbox-vs-Unread bug: query_views.total = 14 but
    // folder_messages has 72 unread rows. The store must NOT inflate
    // totalForFolder from the membership projection (that produces a
    // hybrid count All=14 / Unread=72 that violates R-2.8). Instead
    // it must reset the local query view and let ensureFolderWindow
    // rebuild it from the JMAP server, after which whatever the
    // server says is canonical for BOTH All and Unread.
    const folder = makeFolder(1, { total_emails: 14, unread_emails: 0 });
    const folderRows = Array.from({ length: 72 }, (_, index) => (
      makeRow(index + 1, { is_seen: 0 })
    ));
    const view: any = {
      rows: folderRows.slice(0, 14),
      folderRows,
      total: 14,
    };
    // When the store invalidates and re-fetches via ensureFolderWindow
    // the server returns the authoritative answer: 72 messages exist
    // and the query view should know about all of them.
    view.onEnsureWindow = () => {
      view.rows = folderRows.slice(0, 100);
      view.total = 72;
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();

    expect(repo._calls.checkFolderViewConsistency).toBeGreaterThan(0);
    expect((repo._calls as any).resetViewForFolder).toBeGreaterThan(0);
    expect(repo._calls.ensureFolderWindow).toBeGreaterThan(0);
    expect(mailStore.totalForFolder).toBe(72);
  });

  it('does not loop when the server-confirmed total still disagrees with stale folder_messages', async () => {
    // After the first drift rebuild, the server says 14 messages
    // exist (folder_messages is the stale projection). The store
    // must trust that result and NOT keep resetting the canonical
    // view on every consistency check.
    const folder = makeFolder(1, { total_emails: 14, unread_emails: 0 });
    const folderRows = Array.from({ length: 72 }, (_, index) => (
      makeRow(index + 1, { is_seen: 0 })
    ));
    const view: any = {
      rows: folderRows.slice(0, 14),
      folderRows,
      total: 14,
    };
    // Server-side rebuild still returns 14 — the stale 72 lives in
    // folder_messages from an older index pass and will be reaped by
    // a future cleanup. The store must not keep resetting.
    view.onEnsureWindow = () => {
      view.rows = folderRows.slice(0, 14);
      view.total = 14;
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    const resetsAfterFirstOpen = (repo._calls as any).resetViewForFolder ?? 0;

    // Repeated broadcasts during the visit must not retrigger
    // drift-driven resets. The rebuild attempt is one-shot per
    // folder visit; explicit refresh is the recovery path.
    for (let i = 0; i < 5; i += 1) {
      repo.triggerBroadcast(['messages']);
    }
    await flush();

    expect((repo._calls as any).resetViewForFolder ?? 0).toBe(resetsAfterFirstOpen);
    expect(mailStore.totalForFolder).toBe(14);
  });

  it('does nothing when the query view total agrees with folder_messages', async () => {
    const folder = makeFolder(1, { total_emails: 3 });
    const rows = [makeRow(1), makeRow(2), makeRow(3)];
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: { rows, folderRows: rows, total: 3 } },
    });
    await flush();

    expect((repo._calls as any).resetViewForFolder ?? 0).toBe(0);
    expect(mailStore.totalForFolder).toBe(3);
  });

  it('allows a legitimate server-confirmed shrink to lower totalForFolder', async () => {
    // The peer-delete-shrink path must keep working: query view goes
    // from 3 to 1 and totalForFolder follows even though folder
    // membership in our fake repo still says 3 momentarily. This
    // proves we removed the membership lower-bound that previously
    // prevented shrinks.
    const folder = makeFolder(1, { total_emails: 3, unread_emails: 0 });
    const view: any = {
      rows: [makeRow(1), makeRow(2), makeRow(3)],
      folderRows: [makeRow(1), makeRow(2), makeRow(3)],
      total: 3,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(mailStore.totalForFolder).toBe(3);

    view.rows = [makeRow(1)];
    view.total = 1;
    repo.triggerBroadcast(['messages']);
    await flush();

    expect(mailStore.totalForFolder).toBe(1);
  });
});

describe('selectAllLoadedMessages', () => {
  it('selects every cached row in the current query view, not just painted rows', async () => {
    const rows = Array.from({ length: 1500 }, (_, index) => makeRow(index + 1));
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 1500 })],
      views: { 1: { rows, total: 1500 } },
    });
    await flush();

    expect(mailStore.messages.filter(Boolean)).toHaveLength(100);

    await mailStore.selectAllLoadedMessages();

    expect(mailStore.selectedIds.size).toBe(1500);
    expect(mailStore.selectedIds.has(1)).toBe(true);
    expect(mailStore.selectedIds.has(1500)).toBe(true);
    expect(repo._calls.ensureFolderWindow).toBe(0);
  });

  it('selects only unread rows in the canonical query view when unreadOnly is set', async () => {
    // Per R-2.8, Unread is a strict subset of All; selecting under
    // the Unread filter must source from the same query view that
    // All renders, not from a broader membership projection. The
    // store filters by is_seen on the canonical rows.
    const { mailStore } = await setupStore({
      folders: [makeFolder(1, { total_emails: 4 })],
      views: {
        1: {
          rows: [
            makeRow(1, { is_seen: 1 }),
            makeRow(2, { is_seen: 0 }),
            makeRow(3, { is_seen: 1 }),
            makeRow(4, { is_seen: 0 }),
          ],
          total: 4,
        },
      },
    });
    await flush();
    mailStore.selectedIds = new Set([1]);

    await mailStore.selectAllLoadedMessages({ unreadOnly: true });

    expect([...mailStore.selectedIds].sort((a, b) => a - b)).toEqual([2, 4]);
  });

  it('with flaggedOnly selects only starred rows, ANDed with unreadOnly', async () => {
    const { mailStore } = await setupStore({
      folders: [makeFolder(1, { total_emails: 4 })],
      views: {
        1: {
          rows: [
            makeRow(1, { is_seen: 1, is_flagged: 1 }),
            makeRow(2, { is_seen: 0, is_flagged: 0 }),
            makeRow(3, { is_seen: 0, is_flagged: 1 }),
            makeRow(4, { is_seen: 1, is_flagged: 0 }),
          ],
          total: 4,
        },
      },
    });
    await flush();

    await mailStore.selectAllLoadedMessages({ flaggedOnly: true });
    expect([...mailStore.selectedIds].sort((a, b) => a - b)).toEqual([1, 3]);

    await mailStore.selectAllLoadedMessages({ unreadOnly: true, flaggedOnly: true });
    expect([...mailStore.selectedIds]).toEqual([3]);
  });

  it('does not select rows that only exist in folder_messages but not in the canonical query view', async () => {
    // Selection must mirror what All can render. A row that only
    // lives in folder_messages (because of a stale projection) is
    // NOT in the open folder from the user's perspective and must
    // not become selectable. This is the spec invariant that Unread
    // cannot exceed All. We use matching query/folder rows to keep
    // drift detection out of the picture; the assertion is about
    // selection sourcing, not the rebuild path.
    const rows = [
      makeRow(1, { is_seen: 0 }),
      makeRow(2, { is_seen: 0 }),
    ];
    const { mailStore } = await setupStore({
      folders: [makeFolder(1, { total_emails: 2 })],
      views: { 1: { rows, folderRows: rows, total: 2 } },
    });
    await flush();

    await mailStore.selectAllLoadedMessages({ unreadOnly: true });

    expect([...mailStore.selectedIds].sort((a, b) => a - b)).toEqual([1, 2]);
  });
});

describe('expandFolderViewIntoMemory', () => {
  it('reads every cached canonical row into messages so dense filters can see the whole folder', async () => {
    // The Unread-shows-83-of-1400 bug, scaled up: the canonical view
    // has the full folder cached locally in query_view_items +
    // messages, but mailStore.messages only contains the ~100 rows
    // the virtualizer pulled for the visible window. A dense local
    // filter would see ~83 unread out of 100 instead of 9917 of
    // 10000. Expanding the buffer to the full canonical view fixes
    // the filter without changing its source (still query_view_items).
    const rows = Array.from({ length: 10_000 }, (_, index) => (
      makeRow(index + 1, { is_seen: index < 9917 ? 0 : 1 })
    ));
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 10_000 })],
      views: { 1: { rows, total: 10_000 } },
    });
    await flush();

    // After initial paint the buffer holds only the first page.
    expect(mailStore.messages.filter(Boolean)).toHaveLength(100);
    const readsBefore = repo._calls.listMessagesForView;

    await mailStore.expandFolderViewIntoMemory();

    expect(mailStore.messages.filter(Boolean)).toHaveLength(10_000);
    expect(mailStore.messages.at(-1)?.id).toBe(10_000);
    expect(repo._calls.listMessagesForView - readsBefore).toBe(1);
    expect(repo._calls.ensureFolderWindow).toBe(0);
    // Verify the buffer can support the Unread invariant: filtering
    // by is_seen=0 against the expanded buffer recovers all 9917
    // unread rows in the cache, not just the unread rows that
    // happened to be in the 100-row visible window.
    expect(mailStore.messages.filter((row) => Number(row?.is_seen) === 0))
      .toHaveLength(9917);
  });

  it('coalesces parallel expansion calls into one SQLite read', async () => {
    const rows = Array.from({ length: 10_000 }, (_, index) => makeRow(index + 1));
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 10_000 })],
      views: { 1: { rows, total: 10_000 } },
    });
    await flush();
    const readsBefore = repo._calls.listMessagesForView;

    await Promise.all([
      mailStore.expandFolderViewIntoMemory(),
      mailStore.expandFolderViewIntoMemory(),
      mailStore.expandFolderViewIntoMemory(),
    ]);

    expect(repo._calls.listMessagesForView - readsBefore).toBe(1);
    expect(mailStore.messages.filter(Boolean)).toHaveLength(10_000);
  });

  it('is a no-op when the buffer already covers the canonical total', async () => {
    const rows = [makeRow(1), makeRow(2), makeRow(3)];
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 3 })],
      views: { 1: { rows, total: 3 } },
    });
    await flush();
    const readsBefore = repo._calls.listMessagesForView;

    await mailStore.expandFolderViewIntoMemory();

    expect(repo._calls.listMessagesForView - readsBefore).toBe(0);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([1, 2, 3]);
  });

  it('does not write into a folder that has been switched away from mid-read', async () => {
    // A real folder switch happens synchronously in selectFolder. If
    // a long expansion is in flight against the old folder when the
    // user clicks a different one, the result must not splice into
    // the new folder's buffer.
    const archiveRows = Array.from({ length: 10_000 }, (_, index) => (
      makeRow(index + 1, { is_seen: 0 })
    ));
    const inboxRows = [makeRow(99_999)];
    const { mailStore, repo } = await setupStore({
      folders: [
        makeFolder(1, { name: 'Inbox', total_emails: 1 }),
        makeFolder(2, { name: 'Archive', role: 'archive', total_emails: 10_000 }),
      ],
      views: {
        1: { rows: inboxRows, total: 1 },
        2: { rows: archiveRows, total: 10_000 },
      },
    });
    await flush();
    mailStore.selectFolder(2);
    await flush();
    expect(mailStore.currentFolderId).toBe(2);

    let releaseRead: () => void = () => {};
    const reads: Array<Promise<any>> = [];
    const originalRead = repo.listMessagesForView;
    repo.listMessagesForView = async (args) => {
      if (args.folderId === 2 && args.limit >= 10_000) {
        const block = new Promise<void>((resolve) => { releaseRead = resolve; });
        reads.push(block);
        await block;
      }
      return originalRead.call(repo, args);
    };

    const expandPromise = mailStore.expandFolderViewIntoMemory();
    await flush();

    mailStore.selectFolder(1);
    await flush();
    expect(mailStore.currentFolderId).toBe(1);

    releaseRead();
    await expandPromise;
    await flush();

    // The expansion must NOT have replaced the inbox buffer with the
    // archive rows. Inbox still shows its own one-row view.
    expect(mailStore.messages.map((row) => row?.id)).toEqual([99_999]);
    expect(mailStore.totalForFolder).toBe(1);
  });
});

describe('_loadPage sparse-cache fallthrough', () => {
  it('falls through to ensureFolderWindow when query_view_items has fewer rows than state.total', async () => {
    // Folder reports 4 messages but the cache only has 1 entry
    // (e.g. an interrupted indexer). The previous bug short-circuited
    // on `cached.length > 0` and never went to the network, leaving
    // 3 placeholder rows stuck forever. The fix is to compare cache
    // size against the expected count derived from state.total.
    const folder = makeFolder(1, { total_emails: 4 });
    const view: any = { rows: [makeRow(1)], total: 4 };
    let networkFilledTo = 1;
    view.onEnsureWindow = () => {
      // Server-side population: bring the view up to its full set
      // of 4 rows so the second positional read returns everything.
      if (networkFilledTo < 4) {
        view.rows = [
          makeRow(1), makeRow(2), makeRow(3), makeRow(4),
        ];
        networkFilledTo = 4;
      }
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(repo._calls.ensureFolderWindow).toBeGreaterThanOrEqual(1);
    expect(mailStore.messages.map((m) => m.id)).toEqual([1, 2, 3, 4]);
    expect(mailStore.totalForFolder).toBe(4);
  });

  it('falls through to ensureFolderWindow when cached positions are only placeholders', async () => {
    // A query view can be positionally covered while the joined
    // message metadata has been removed by external changes. Treating
    // those placeholders as a complete cache hit leaves the Inbox with
    // no real rows until a manual refresh.
    const folder = makeFolder(1, { total_emails: 3 });
    const view: any = {
      rows: [undefined, undefined, undefined],
      total: 3,
      returnPlaceholders: true,
    };
    view.onEnsureWindow = () => {
      view.rows = [makeRow(1), makeRow(2), makeRow(3)];
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(repo._calls.ensureFolderWindow).toBeGreaterThanOrEqual(1);
    expect(mailStore.messages.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it('does not loop on a persistently failing _loadPage (the ensureLoaded spam guard)', async () => {
    // Previously, ensureLoaded's .finally re-pump kept firing
    // ensureLoaded(0, 100) every microtask when _loadPage threw,
    // because state.requestedRange was still set and state.paintedRanges
    // was still uncovered. The console flooded with
    //   [mail-store] ensureLoaded failed { offset: 0, err: Error }
    // Guard: once a range fails, do not auto-retry it from the
    // .finally re-pump. The user can recover via scroll or refresh.
    const folder = makeFolder(1, { total_emails: 5 });
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: { rows: [], total: 5 } },
    });
    let calls = 0;
    repo.ensureFolderWindow = async () => {
      calls += 1;
      throw new Error('simulated sync failure');
    };
    mailStore.setRequestedRange(1, 0, 100);
    await mailStore.ensureLoaded(0, 100);
    await flush();
    const after = calls;
    await flush();
    await flush();
    expect(calls).toBe(after); // no further auto-retries
    expect(calls).toBeLessThanOrEqual(2); // at most the original call + maybe a single re-pump
  });

  it('does not refetch from the server when the cache is fully covered', async () => {
    const folder = makeFolder(1, { total_emails: 3 });
    const view = { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(mailStore.messages).toHaveLength(3);
    // First-time visit needs no network call because the cache
    // already satisfies the visible window.
    expect(repo._calls.ensureFolderWindow).toBe(0);
  });
});

// Delete / move-to-Trash coverage lives in
// tests/unit/sync/jmap-outbox-delete.test.js. That suite drives the
// outbox + handlers + in-memory engine end-to-end so it can assert
// the cache invariants the store relies on (folder_memberships,
// query_view_items positions, query_views.total). Mocked-store
// assertions previously made here could only prove "the store called
// the outbox", which was the exact illusion behind the original bug.

describe('reading pane cache work', () => {
  const cached = { body_fetched_at: 1_700_000_000_000 };

  it('keeps the displayed body when message metadata changes', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1)],
      views: { 1: { rows: [makeRow(1, cached)], total: 1 } },
    });
    mailStore.selectFolder(1);
    await flushWithTimers();
    mailStore.selectMessage(1);
    await flushWithTimers();
    const body = mailStore.messageBody;
    expect(body).not.toBeNull();
    const read = vi.spyOn(repo, 'getMessageBodyForDisplay');
    repo.setView(1, { rows: [makeRow(1, { ...cached, is_flagged: 1 })], total: 1 });
    repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
    await vi.waitFor(() => expect(mailStore.openMessage?.is_flagged).toBe(1));
    expect(read).not.toHaveBeenCalled();
    expect(mailStore.messageBody).toBe(body);
  });

  it('recovers an open body after a failed request when another tab caches it', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1)],
      views: { 1: { rows: [makeRow(1)], total: 1 } },
    });
    await flushWithTimers();
    const read = vi.spyOn(repo, 'getMessageBodyForDisplay')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ text: 'now cached', html: '', attachments: [] });
    mailStore.selectMessage(1);
    await flushWithTimers();
    expect(mailStore.messageBody).toBeNull();
    repo.triggerBroadcast([TABLE_FAMILIES.FOLDERS]);
    await flushWithTimers();
    expect(read).toHaveBeenCalledTimes(1);

    repo.setView(1, { rows: [makeRow(1, cached)], total: 1 });
    repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
    await flushWithTimers();
    expect(mailStore.messageBody?.text).toBe('now cached');
  });

  it('retries a failed, uncached open when sync resumes', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1)],
      views: { 1: { rows: [makeRow(1)], total: 1 } },
    });
    await flushWithTimers();
    const read = vi.spyOn(repo, 'getMessageBodyForDisplay')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ text: 'loaded after reconnect', html: '', attachments: [] });
    mailStore.selectMessage(1);
    await flushWithTimers();
    expect(mailStore.messageBody).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);

    repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
    await flushWithTimers();
    expect(mailStore.messageBody?.text).toBe('loaded after reconnect');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('lets later cache updates recover an open body after an immediate retry fails', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1)],
      views: { 1: { rows: [makeRow(1, cached)], total: 1 } },
    });
    await flushWithTimers();
    const read = vi.spyOn(repo, 'getMessageBodyForDisplay')
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockRejectedValueOnce(new Error('still unavailable'))
      .mockResolvedValue({ text: 'recovered', html: '', attachments: [] });
    mailStore.selectMessage(1);
    await flushWithTimers();
    expect(mailStore.messageBody).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);

    repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
    await flushWithTimers();
    expect(mailStore.messageBody?.text).toBe('recovered');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('recovers when a cache update arrives before the original body request fails', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1)],
      views: { 1: { rows: [makeRow(1)], total: 1 } },
    });
    await flushWithTimers();
    let rejectFirst: (error: Error) => void = () => {};
    const first = new Promise<never>((_resolve, reject) => { rejectFirst = reject; });
    const read = vi.spyOn(repo, 'getMessageBodyForDisplay')
      .mockReturnValueOnce(first)
      .mockResolvedValue({ text: 'now cached', html: '', attachments: [] });
    mailStore.selectMessage(1);
    repo.setView(1, { rows: [makeRow(1, cached)], total: 1 });
    repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
    await flushWithTimers();
    expect(mailStore.openMessage?.body_fetched_at).toBe(cached.body_fetched_at);
    expect(read).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('offline'));
    await flushWithTimers();
    expect(mailStore.messageBody?.text).toBe('now cached');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('hands the inline decoder a canonical MIME type', async () => {
    const { mailStore, repo } = await setupStore();
    repo.downloadAttachment = async () => new Blob([
      Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    ]);
    const decode = vi.fn(async (blob: Blob) => ({
      width: blob.type === 'image/png' ? 1 : 0,
      height: 1,
      close: vi.fn(),
    }));
    vi.stubGlobal('createImageBitmap', decode);
    try {
      expect(await mailStore.loadInlineImageUrl('blob', ' Image/PNG ', 'image.png', 1))
        .toMatch(/^data:image\/png;base64,/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('silently leaves an oversized inline image available as an attachment', async () => {
    const { mailStore, repo } = await setupStore();
    const failure = Object.assign(new Error('JMAP download exceeds the byte limit'), { type: 'tooLarge' });
    repo.downloadAttachment = vi.fn().mockRejectedValue(failure);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await mailStore.loadInlineImageUrl('blob', 'image/png', 'image.png', 1)).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('updates folder progress and tag counts once for a combined notification', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 2 })],
      views: { 1: { rows: [makeRow(1)], total: 2 } },
    });
    await flushWithTimers();
    const tags = vi.spyOn(repo, 'listMessageKeywords');
    repo.setView(1, {
      rows: [makeRow(1), makeRow(2, { keywords_json: '{"$label2":true}' })],
      total: 2,
    });
    repo.triggerBroadcast([TABLE_FAMILIES.FOLDERS, TABLE_FAMILIES.MESSAGES]);
    await flushWithTimers();
    expect(mailStore.folders[0]?.index_covered).toBe(2);
    expect(mailStore.tagCounts.get('$label2')).toBe(1);
    expect(tags).toHaveBeenCalledTimes(1);
  });

  it('refreshes tag counts when the folder list read fails in a combined notification', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1)],
      views: { 1: { rows: [makeRow(1)], total: 1 } },
    });
    await flushWithTimers();
    vi.spyOn(repo, 'listFolders').mockRejectedValueOnce(new Error('folder read failed'));
    repo.setView(1, {
      rows: [makeRow(1, { keywords_json: '{"$label2":true}' })],
      total: 1,
    });
    repo.triggerBroadcast([TABLE_FAMILIES.FOLDERS, TABLE_FAMILIES.MESSAGES]);
    await flushWithTimers();
    expect(mailStore.tagCounts.get('$label2')).toBe(1);
  });

  it('leaves known cached bodies out of initial and neighbor prefetch', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1), makeFolder(2)],
      views: { 2: { rows: [makeRow(1, cached), makeRow(2, cached), makeRow(3)], total: 3 } },
    });
    const prefetch = vi.spyOn(repo, 'ensureMessageBodies');
    mailStore.selectFolder(2);
    await flushWithTimers();
    expect(prefetch).toHaveBeenCalledExactlyOnceWith(1, [3], [3]);
    prefetch.mockClear();
    mailStore.selectMessage(1);
    await flushWithTimers();
    expect(prefetch).toHaveBeenCalledExactlyOnceWith(1, [3], [3]);
  });
});

describe('enqueueVisibleBodyPrefetch (scroll-driven body prefetch)', () => {
  it('enqueues only rows that have metadata loaded AND no body yet', async () => {
    // The MessageList virtualizer calls this with the start/end of
    // the visible window every 100ms during a scroll. The prefetch
    // must skip rows that are still placeholders (no metadata yet
    // — the next ensureLoaded round trip will fill them) and rows
    // that already have a body in body_values (body_fetched_at is
    // non-null), so we never re-issue an Email/get for a body
    // the user already has.
    const folder = makeFolder(2, { role: 'archive', total_emails: 10 });
    const view = {
      rows: [
        makeRow(1, { body_fetched_at: null }),
        makeRow(2, { body_fetched_at: null }),
        makeRow(3, { body_fetched_at: 1_700_000_000_000 }), // already fetched
        makeRow(4, { body_fetched_at: null }),
        makeRow(5, { body_fetched_at: null }),
      ],
      total: 5,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 2: view },
    });
    mailStore.selectFolder(2);
    await flushWithTimers();

    const batches = [];
    repo.ensureMessageBodies = async (_accountId, ids) => {
      batches.push([...ids]);
      return { fetched: ids.length };
    };

    mailStore.enqueueVisibleBodyPrefetch(0, 5);
    await flushWithTimers();

    // One batch containing the 4 un-fetched rows; the already-
    // fetched row 3 is skipped.
    expect(batches).toHaveLength(1);
    expect(batches[0].sort((a, b) => a - b)).toEqual([1, 2, 4, 5]);
  });

  it('drains distinct visible-window enqueues in FIFO batches', async () => {
    // A fast scroll can fire the watcher multiple times in quick
    // succession. We deliberately do not cancel in-flight or pending
    // batches in the store: cancellation has tricky interactions
    // with click-time piggybacking. The important contract here is
    // simpler: distinct windows drain in FIFO order in
    // BODY_PREFETCH_BATCH-sized batches. Duplicate ids across a
    // completed batch are the backend's job to ignore via
    // body_fetched_at; the store only avoids duplicates that are
    // currently pending in bodyQueued.
    const folder = makeFolder(2, { role: 'archive', total_emails: 200 });
    const rows = [];
    for (let i = 1; i <= 200; i += 1) {
      rows.push(makeRow(i, { body_fetched_at: null }));
    }
    const view = { rows, total: 200 };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 2: view },
    });
    mailStore.selectFolder(2);
    await flushWithTimers();

    const batches = [];
    repo.ensureMessageBodies = async (_accountId, ids) => {
      batches.push([...ids]);
      return { fetched: ids.length };
    };

    mailStore.enqueueVisibleBodyPrefetch(0, 25);
    mailStore.enqueueVisibleBodyPrefetch(25, 50);
    await flushWithTimers();

    expect(batches).toHaveLength(2);
    expect(batches[0]).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(batches[1]).toEqual(Array.from({ length: 25 }, (_, i) => i + 26));
  });

  it('does NOT cancel the in-flight batch (callers waiting on its ids must still resolve)', async () => {
    // The store must leave an already-running ensureMessageBodies
    // alone. The worker-side _bodyFetchInflight map (see
    // jmap-backend.test.js > 'shares a single Email/get round trip
    // across concurrent callers') gives a user click during prefetch
    // a chance to piggyback on the in-flight batch; if we cancelled
    // or rewrote that in-flight batch, that piggyback could hang or
    // duplicate the request.
    const folder = makeFolder(2, { role: 'archive', total_emails: 50 });
    const rows = [];
    for (let i = 1; i <= 50; i += 1) {
      rows.push(makeRow(i, { body_fetched_at: null }));
    }
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 2: { rows, total: 50 } },
    });
    mailStore.selectFolder(2);
    await flushWithTimers();

    let releaseInflight;
    const inflight = new Promise((resolve) => { releaseInflight = resolve; });
    const resolvedBatches = [];
    repo.ensureMessageBodies = async (_accountId, ids) => {
      await inflight;
      resolvedBatches.push([...ids]);
      return { fetched: ids.length };
    };

    mailStore.enqueueVisibleBodyPrefetch(0, 25);
    await flushWithTimers();

    // Re-issue with a different window mid-flight. This should add
    // pending work but must not mutate the already-spliced in-flight
    // batch.
    mailStore.enqueueVisibleBodyPrefetch(25, 50);
    await flushWithTimers();

    // Release the in-flight; it must resolve with the ORIGINAL ids
    // (rows 1-25), not the discarded ones.
    releaseInflight();
    await flushWithTimers();

    expect(resolvedBatches[0]).toBeTruthy();
    expect(resolvedBatches[0]).toContain(1);
    expect(resolvedBatches[0]).toContain(25);
    expect(resolvedBatches[0]).not.toContain(50);
  });

  it('is a no-op when no row needs a body fetch (everything is already cached)', async () => {
    const folder = makeFolder(2, { role: 'archive', total_emails: 3 });
    const view = {
      rows: [
        makeRow(1, { body_fetched_at: 1 }),
        makeRow(2, { body_fetched_at: 1 }),
        makeRow(3, { body_fetched_at: 1 }),
      ],
      total: 3,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 2: view },
    });
    mailStore.selectFolder(2);
    await flushWithTimers();

    let calls = 0;
    repo.ensureMessageBodies = async () => {
      calls += 1;
      return { fetched: 0 };
    };

    mailStore.enqueueVisibleBodyPrefetch(0, 3);
    await flushWithTimers();

    expect(calls).toBe(0);
  });

  it('skips undefined slots so the prefetch survives a partially-loaded window', async () => {
    // selectFolder paints rows from cache before ensureFolderWindow
    // completes; in that window state.rows can have undefined
    // slots. The prefetch must not throw or enqueue garbage; it
    // should just enqueue what's actually there and wait for the
    // next throttled tick (after metadata lands) to pick up the
    // rest.
    const folder = makeFolder(2, { role: 'archive', total_emails: 5 });
    const view = {
      rows: [
        makeRow(1, { body_fetched_at: null }),
        undefined,
        makeRow(3, { body_fetched_at: null }),
        undefined,
        makeRow(5, { body_fetched_at: null }),
      ],
      total: 5,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 2: view },
    });
    mailStore.selectFolder(2);
    await flushWithTimers();

    const batches = [];
    repo.ensureMessageBodies = async (_accountId, ids) => {
      batches.push([...ids]);
      return { fetched: ids.length };
    };

    mailStore.enqueueVisibleBodyPrefetch(0, 5);
    await flushWithTimers();

    expect(batches).toHaveLength(1);
    expect(batches[0].sort((a, b) => a - b)).toEqual([1, 3, 5]);
  });
});

describe('selectMessage marks unread as seen via the auto-drained outbox', () => {
  it('writes the optimistic $seen patch and enqueues a setKeywords mutation; the worker drains it on its own', async () => {
    // Contract under test: the store's only job is to write the
    // optimistic patch and enqueue the pending_mutations row. The
    // worker-side OutboxRunner picks the row up via the
    // onMutationInserted hook fired from PENDING_MUTATION_INSERT
    // (wired in db/handlers.js + sync/sync-host.js + db/shared-worker.js),
    // so the store deliberately does NOT call runMutation or
    // drainOutbox itself. Earlier "store forgot to kick the outbox"
    // bug is impossible to re-introduce as long as the worker
    // auto-drain hook is wired.
    const folder = makeFolder(1, { total_emails: 1 });
    const unread = makeRow(7, { is_seen: 0, keywords_json: '{}' });
    const view = { rows: [unread], total: 1 };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();

    const replaceCalls = [];
    repo.replaceMessageKeywordsMany = async (items) => {
      replaceCalls.push(...items);
      return { ok: true, applied: items.length };
    };
    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 99 };
    };
    const runMutationCalls = [];
    repo.runMutation = async (accountId, mutationId) => {
      runMutationCalls.push({ accountId, mutationId });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };
    const drainCalls = [];
    repo.drainOutbox = async (accountId) => {
      drainCalls.push(accountId);
      return { attempted: 0, succeeded: 0, failed: 0 };
    };

    mailStore.selectMessage(7);
    await flush();

    expect(replaceCalls).toHaveLength(1);
    expect(replaceCalls[0].messageId).toBe(7);
    expect(replaceCalls[0].keywords).toContain('$seen');

    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].mutationType).toBe('setKeywords');
    expect(insertCalls[0].targetMessageId).toBe(7);
    expect(JSON.parse(insertCalls[0].requestJson)).toEqual({ messageIds: [7], add: ['$seen'], remove: [] });
    expect(JSON.parse(insertCalls[0].optimisticPatchJson)).toEqual({ is_seen: 1 });

    // The store must NOT pump the queue itself; that's the worker's
    // job now. If these arrays grow, someone re-added an explicit
    // kick in the caller and the new auto-drain hook is being
    // bypassed (likely re-introducing the cross-caller "did I
    // remember to drain?" footgun).
    expect(runMutationCalls).toHaveLength(0);
    expect(drainCalls).toHaveLength(0);
  });

  it('does not enqueue a mutation when clicking an already-seen message', async () => {
    // _setSeen short-circuits when local is_seen already matches the
    // requested state, so no insertPendingMutation happens. This
    // keeps the queue from filling with no-op rows when the user
    // clicks a read message or scrolls past read mail.
    const folder = makeFolder(1, { total_emails: 1 });
    const seen = makeRow(8, { is_seen: 1, keywords_json: '{"$seen":true}' });
    const view = { rows: [seen], total: 1 };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();

    let replaceCalls = 0;
    repo.replaceMessageKeywords = async () => { replaceCalls += 1; };
    let insertCalls = 0;
    repo.insertPendingMutation = async () => {
      insertCalls += 1;
      return { id: 1 };
    };

    mailStore.selectMessage(8);
    await flush();

    expect(replaceCalls).toBe(0);
    expect(insertCalls).toBe(0);
  });

  it('queues one semantic markManySeen operation for backend chunking', async () => {
    const folder = makeFolder(1, { total_emails: 750 });
    const rows = Array.from({ length: 750 }, (_, index) => makeRow(index + 1, {
      is_seen: 0,
      keywords_json: '{}',
    }));
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: { rows, total: 750 } },
    });
    await flush();

    const replaceCalls = [];
    repo.replaceMessageKeywordsMany = async (items) => {
      replaceCalls.push(items);
      return { ok: true, applied: items.length };
    };
    repo.replaceMessageKeywords = async () => {
      throw new Error('single-row keyword replacement should not be used for bulk mark seen');
    };
    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 100 + insertCalls.length };
    };

    const changed = await mailStore.markManySeen(rows.map((row) => row.id), true);

    expect(changed).toBe(750);
    expect(replaceCalls).toHaveLength(1);
    expect(replaceCalls[0]).toHaveLength(750);
    expect(insertCalls).toHaveLength(1);
    expect(JSON.parse(insertCalls[0].requestJson).messageIds).toHaveLength(750);
    expect(JSON.parse(insertCalls[0].requestJson)).toMatchObject({
      add: ['$seen'],
      remove: [],
    });
  });
});

describe('starring ($flagged via setKeywordsMany)', () => {
  async function seed(rows) {
    const folder = makeFolder(1, { total_emails: rows.length });
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: { rows, total: rows.length } },
    });
    await flush();
    mailStore.selectFolder(folder.id);
    await flush();
    const batches = [];
    repo.replaceMessageKeywordsMany = async (items) => {
      batches.push(items);
      return { ok: true, applied: items.length };
    };
    const inserts = [];
    repo.insertPendingMutation = async (input) => {
      inserts.push(input);
      return { id: 100 + inserts.length };
    };
    return { mailStore, batches, inserts };
  }

  it('markManyFlagged stars only the rows that are not already starred, in one batch', async () => {
    const { mailStore, batches, inserts } = await seed([
      makeRow(1, { is_flagged: 0, keywords_json: '{"$seen":true}' }),
      makeRow(2, { is_flagged: 1, keywords_json: '{"$flagged":true}' }),
      makeRow(3, { is_flagged: 0, keywords_json: '{}' }),
    ]);

    const changed = await mailStore.markManyFlagged([1, 2, 3], true);

    expect(changed).toBe(2);
    expect(batches).toHaveLength(1);
    expect(batches[0].map((item) => item.messageId)).toEqual([1, 3]);
    expect(batches[0][0].keywords).toEqual(['$seen', '$flagged']);
    expect(inserts).toHaveLength(1);
    expect(inserts[0].targetMessageId).toBeNull();
    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [1, 3],
      add: ['$flagged'],
      remove: [],
    });
    expect(JSON.parse(inserts[0].optimisticPatchJson)).toEqual({ is_flagged: 1 });
  });

  it('markManyFlagged(false) removes the keyword and is a no-op on unstarred rows', async () => {
    const { mailStore, batches, inserts } = await seed([
      makeRow(1, { is_flagged: 1, keywords_json: '{"$flagged":true,"$seen":true}' }),
      makeRow(2, { is_flagged: 0, keywords_json: '{}' }),
    ]);

    expect(await mailStore.markManyFlagged([2], false)).toBe(0);
    expect(inserts).toHaveLength(0);

    expect(await mailStore.markManyFlagged([1], false)).toBe(1);
    expect(batches[0][0].keywords).toEqual(['$seen']);
    expect(inserts[0].targetMessageId).toBe(1);
    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [1],
      add: [],
      remove: ['$flagged'],
    });
  });

  it('toggleManyFlagged is modal: any starred row in the selection unstars them all', async () => {
    const { mailStore, inserts } = await seed([
      makeRow(1, { is_flagged: 0, keywords_json: '{}' }),
      makeRow(2, { is_flagged: 1, keywords_json: '{"$flagged":true}' }),
    ]);

    await mailStore.toggleManyFlagged([1, 2]);

    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [2],
      add: [],
      remove: ['$flagged'],
    });
  });

  it('toggleManyFlagged stars the whole selection when none is starred', async () => {
    const { mailStore, inserts } = await seed([
      makeRow(1, { is_flagged: 0, keywords_json: '{}' }),
      makeRow(2, { is_flagged: 0, keywords_json: '{}' }),
    ]);

    await mailStore.toggleManyFlagged([1, 2]);

    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [1, 2],
      add: ['$flagged'],
      remove: [],
    });
  });

  it('skips scheduled rows', async () => {
    const { mailStore, inserts } = await seed([
      makeRow(1, { is_flagged: 0, keywords_json: '{}', scheduled_undo_status: 'pending' }),
      makeRow(2, { is_flagged: 0, keywords_json: '{}' }),
    ]);

    expect(await mailStore.markManyFlagged([1, 2], true)).toBe(1);
    expect(JSON.parse(inserts[0].requestJson).messageIds).toEqual([2]);
  });
});

describe('tags (setTagsMany over setKeywordsMany)', () => {
  async function seed(rows) {
    const folder = makeFolder(1, { total_emails: rows.length });
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: { rows, total: rows.length } },
    });
    await flush();
    mailStore.selectFolder(folder.id);
    await flush();
    const batches = [];
    repo.replaceMessageKeywordsMany = async (items) => {
      batches.push(items);
      return { ok: true, applied: items.length };
    };
    const inserts = [];
    repo.insertPendingMutation = async (input) => {
      inserts.push(input);
      return { id: 100 + inserts.length };
    };
    return { mailStore, batches, inserts };
  }

  it('lowercases keywords, skips rows already carrying the canonical key, and queues one batch (MK-1.5)', async () => {
    const { mailStore, batches, inserts } = await seed([
      makeRow(1, { keywords_json: '{"$seen":true}' }),
      makeRow(2, { keywords_json: '{"work":true}' }),
      makeRow(3, { keywords_json: '{}' }),
    ]);

    expect(await mailStore.setTagsMany([1, 2, 3], { add: ['Work'] })).toBe(2);

    expect(batches).toHaveLength(1);
    expect(batches[0].map((item) => item.messageId)).toEqual([1, 3]);
    expect(batches[0][0].keywords).toEqual(['$seen', 'work']);
    expect(inserts).toHaveLength(1);
    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [1, 3],
      add: ['work'],
      remove: [],
    });
    expect(inserts[0].optimisticPatchJson).toBeNull();
  });

  it('writes the canonical key beside another cached spelling so derived columns follow (MK-1.5)', async () => {
    const { mailStore, batches, inserts } = await seed([
      makeRow(1, { is_seen: 0, keywords_json: '{"$Seen":true}' }),
      makeRow(2, { keywords_json: '{"Work":true}' }),
    ]);

    expect(await mailStore.markManySeen([1], true)).toBe(1);
    expect(batches[0][0].keywords).toEqual(['$Seen', '$seen']);
    expect(JSON.parse(inserts[0].optimisticPatchJson)).toEqual({ is_seen: 1 });

    expect(await mailStore.setTagsMany([2], { add: ['work'] })).toBe(1);
    expect(batches[1][0].keywords).toEqual(['Work', 'work']);
    // A later removal names both spellings.
    expect(await mailStore.setTagsMany([2], { remove: ['work'] })).toBe(1);
    expect(batches[2][0].keywords).toEqual([]);
    expect(new Set(JSON.parse(inserts[2].requestJson).remove)).toEqual(new Set(['work', 'Work']));
  });

  it('removes every cached spelling and names each on the wire', async () => {
    const { mailStore, batches, inserts } = await seed([
      makeRow(1, { keywords_json: '{"Work":true,"$seen":true}' }),
      makeRow(2, { keywords_json: '{"work":true}' }),
      makeRow(3, { keywords_json: '{}' }),
    ]);

    expect(await mailStore.setTagsMany([1, 2, 3], { remove: ['work'] })).toBe(2);

    expect(batches[0][0].keywords).toEqual(['$seen']);
    expect(batches[0][1].keywords).toEqual([]);
    const request = JSON.parse(inserts[0].requestJson);
    expect(request.messageIds).toEqual([1, 2]);
    expect(request.add).toEqual([]);
    expect(new Set(request.remove)).toEqual(new Set(['work', 'Work']));
  });

  it('drops system keywords from a tag patch and skips scheduled rows', async () => {
    const { mailStore, inserts } = await seed([
      makeRow(1, { keywords_json: '{}', scheduled_undo_status: 'pending' }),
      makeRow(2, { keywords_json: '{}' }),
    ]);

    expect(await mailStore.setTagsMany([1, 2], { add: ['$seen', '$flagged'] })).toBe(0);
    expect(inserts).toHaveLength(0);

    expect(await mailStore.setTagsMany([1, 2], { add: ['$seen', 'receipts'] })).toBe(1);
    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [2],
      add: ['receipts'],
      remove: [],
    });
  });

  it('treats a hidden system keyword as a tag once a definition names it', async () => {
    const { mailStore, inserts } = await seed([
      makeRow(1, { keywords_json: '{"NonJunk":true,"$seen":true}' }),
      makeRow(2, { keywords_json: '{"$seen":true}' }),
    ]);

    expect(await mailStore.setTagsMany([2], { add: ['nonjunk'] })).toBe(0);
    expect(await mailStore.clearTagsMany([1])).toBe(0);
    expect(inserts).toHaveLength(0);

    const settingsStore = useSettingsStore();
    await settingsStore.update({
      messageTags: [
        ...settingsStore.get('messageTags'),
        { keyword: 'nonjunk', name: 'Not junk', color: '#009900', order: 5 },
        { keyword: '$seen', name: 'Read', color: '#FF0000', order: 6 },
      ],
    });

    await mailStore.toggleTagMany([1], 'nonjunk');
    const toggled = JSON.parse(inserts[0].requestJson);
    expect(toggled).toMatchObject({ messageIds: [1], add: [] });
    expect(new Set(toggled.remove)).toEqual(new Set(['nonjunk', 'NonJunk']));
    expect(await mailStore.setTagsMany([2], { add: ['nonjunk', '$seen'] })).toBe(1);
    expect(JSON.parse(inserts[1].requestJson)).toMatchObject({ messageIds: [2], add: ['nonjunk'] });
  });

  it('toggleTagMany removes the tag only when every target carries it', async () => {
    const { mailStore, inserts } = await seed([
      makeRow(1, { keywords_json: '{"work":true}' }),
      makeRow(2, { keywords_json: '{}' }),
    ]);

    await mailStore.toggleTagMany([1, 2], 'work');
    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      messageIds: [2],
      add: ['work'],
      remove: [],
    });

    await mailStore.toggleTagMany([1], 'WORK');
    expect(JSON.parse(inserts[1].requestJson)).toEqual({
      messageIds: [1],
      add: [],
      remove: ['work'],
    });
  });

  it('clearTagsMany strips every tag keyword but leaves system keywords', async () => {
    const { mailStore, batches, inserts } = await seed([
      makeRow(1, { keywords_json: '{"work":true,"$seen":true,"$flagged":true}' }),
      makeRow(2, { keywords_json: '{"receipts":true}' }),
      makeRow(3, { keywords_json: '{"$seen":true}' }),
    ]);

    expect(await mailStore.clearTagsMany([1, 2, 3])).toBe(2);
    expect(batches[0][0].keywords).toEqual(['$seen', '$flagged']);
    expect(batches[0][1].keywords).toEqual([]);
    const request = JSON.parse(inserts[0].requestJson);
    expect(request.messageIds).toEqual([1, 2]);
    expect(new Set(request.remove)).toEqual(new Set(['work', 'receipts']));

    expect(await mailStore.clearTagsMany([3])).toBe(0);
    expect(inserts).toHaveLength(1);
  });

  it('clearTagsMany reads the keywords from the rows the caller shows over an older cached copy', async () => {
    const { mailStore, inserts } = await seed([makeRow(3, { keywords_json: '{"$seen":true}' })]);
    const shown = makeRow(3, { keywords_json: '{"work":true,"$seen":true}' }) as any;

    expect(await mailStore.clearTagsMany([3], { rows: [shown] })).toBe(1);
    expect(JSON.parse(inserts[0].requestJson)).toMatchObject({ messageIds: [3], remove: ['work'] });
  });
});

describe('tag views (MK-3.4)', () => {
  async function seed() {
    const inbox = makeFolder(1, { role: 'inbox', total_emails: 3 });
    const archive = makeFolder(2, { role: null, total_emails: 1 });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive, makeFolder(5, { role: 'archive' }),
        makeFolder(6, { role: 'trash' }), makeFolder(7, { role: 'junk' })],
      views: {
        1: {
          rows: [
            makeRow(1, { keywords_json: '{"$label2":true}', received_at: 1_700_000_000_100 }),
            makeRow(2, { keywords_json: '{"$flagged":true}', is_flagged: 1, received_at: 1_700_000_000_200 }),
            makeRow(3, { keywords_json: '{}', received_at: 1_700_000_000_300 }),
          ],
          total: 3,
        },
        2: {
          rows: [makeRow(4, { keywords_json: '{"$label2":true,"$seen":true}', received_at: 1_700_000_000_400 })],
          total: 1,
        },
      },
    });
    await flush();
    return { mailStore, repo };
  }

  it('addresses a tag view by a stable negative id and presents it as a folder named after the tag', async () => {
    const { mailStore } = await seed();
    const workId = mailStore.tagViewIdFor('$label2');
    expect(workId).toBeLessThan(0);
    expect(mailStore.tagViewIdFor('$LABEL2')).toBe(workId);
    expect(mailStore.tagViewIdFor('receipts')).not.toBe(workId);
    expect(mailStore.isTagViewId(workId)).toBe(true);
    expect(mailStore.isTagViewId(1)).toBe(false);
    expect(mailStore.tagViewKeyword(workId)).toBe('$label2');
    expect(mailStore.folderById(workId)).toMatchObject({ id: workId, name: 'Work', role: null, account_id: 1 });
    expect(mailStore.folderById(mailStore.tagViewIdFor('$flagged'))?.name).toBe('Starred');
    expect(mailStore.folderById(mailStore.tagViewIdFor('receipts'))?.name).toBe('receipts');
  });

  it('selecting a tag view lists the keyword\u2019s rows across folders from the cache and reloads on broadcast', async () => {
    const { mailStore, repo } = await seed();
    const workId = mailStore.tagViewIdFor('$label2');

    mailStore.selectFolder(workId);
    await flush();

    expect(mailStore.currentFolderId).toBe(workId);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([4, 1]);
    expect(mailStore.totalForFolder).toBe(2);
    expect(mailStore.isLoading).toBe(false);
    expect(repo._calls.ensureFolderWindow).toBe(0);

    // A page request is a no-op: the view is loaded whole.
    await mailStore.ensureLoaded(0, 50, workId);
    expect(repo._calls.ensureFolderWindow).toBe(0);
    mailStore.selectMessage(4, workId);
    mailStore.setSelection(workId, new Set([4]));

    // The keyword leaves a row; the MESSAGES broadcast re-reads the view.
    repo.setView(2, { rows: [makeRow(4, { keywords_json: '{"$seen":true}', received_at: 1_700_000_000_400 })], total: 1 });
    repo.triggerBroadcast(['messages']);
    await flush();
    await flush();
    expect(mailStore.messages.map((row) => row?.id)).toEqual([1]);
    expect(mailStore.selectedMessageId).toBe(1);
    expect(mailStore.selectedIds.size).toBe(0);
  });

  it('re-reads a tag view when a message broadcast overlaps a pending manual load', async () => {
    const { mailStore, repo } = await seed();
    const tagId = mailStore.tagViewIdFor('$label2');
    mailStore.selectFolder(tagId);
    await flush();
    mailStore.selectMessage(4, tagId);
    const read = repo.listMessagesForKeyword.bind(repo);
    let release!: () => void;
    const load = vi.spyOn(repo, 'listMessagesForKeyword')
      .mockImplementationOnce(async (params) => {
        const rows = await read(params);
        return new Promise((resolve) => { release = () => resolve(rows); });
      })
      .mockImplementation(read);
    const manual = mailStore.refresh(tagId);
    await flush();
    repo.setView(2, { rows: [], total: 0 });
    repo.triggerBroadcast(['messages']);
    await flush();
    release();
    await manual;
    await flush();
    await flush();

    expect(load).toHaveBeenCalledTimes(2);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([1]);
    expect(mailStore.selectedMessageId).toBe(1);
  });

  it.each([
    { filters: {}, expected: [1, 4] },
    { filters: { unreadOnly: true }, expected: [1] },
    { filters: { flaggedOnly: true }, expected: [4] },
    { filters: { unreadOnly: true, flaggedOnly: true }, expected: [] },
  ])('selects a tag view using its loaded rows with filters $filters', async ({ filters, expected }) => {
    const { mailStore, repo } = await seed();
    repo.setView(1, {
      rows: [makeRow(1, { keywords_json: '{"$label2":true}', is_seen: 0 })],
      total: 1,
    });
    repo.setView(2, {
      rows: [makeRow(4, { keywords_json: '{"$label2":true}', is_flagged: 1 })],
      total: 1,
    });
    const workId = mailStore.tagViewIdFor('$label2');
    mailStore.selectFolder(workId);
    await flush();
    const listFolderRows = vi.spyOn(repo, 'listMessagesForView');

    expect(await mailStore.selectAllLoadedMessages(filters)).toBe(expected.length);

    expect([...mailStore.selectedIds].sort()).toEqual(expected);
    expect(mailStore.selectionFolderId).toBe(expected.length > 0 ? workId : null);
    expect(listFolderRows).not.toHaveBeenCalled();
  });

  it('selects a tag view bound to another column without selecting the primary folder', async () => {
    const { mailStore } = await seed();
    const primaryFolderId = mailStore.currentFolderId;
    const workId = mailStore.tagViewIdFor('$label2');
    const release = mailStore.bindFolderView(workId);
    try {
      await flush();

      expect(await mailStore.selectAllLoadedMessages({ folderId: workId })).toBe(2);

      expect([...mailStore.selectedIds].sort()).toEqual([1, 4]);
      expect(mailStore.selectionFolderId).toBe(workId);
      expect(mailStore.currentFolderId).toBe(primaryFolderId);
    } finally {
      release();
    }
  });

  it('refuses generic moves from a tag view and never treats one as a drop target', async () => {
    const { mailStore, repo } = await seed();
    const workId = mailStore.tagViewIdFor('$label2');
    mailStore.selectFolder(workId);
    await flush();
    const inserts = [];
    repo.insertPendingMutation = async (input) => {
      inserts.push(input);
      return { id: 100 + inserts.length };
    };

    expect(await mailStore.moveMessages([1], 2, { sourceFolderId: workId })).toMatchObject({ succeeded: 0, skipped: 1 });
    expect(mailStore.transferModeForFolder(2, workId)).toBeNull();
    expect(mailStore.transferModeForFolder(workId, 1)).toBeNull();
    expect(inserts).toHaveLength(0);

    // Keyword actions still work from a tag view.
    expect(await mailStore.markManyFlagged([1], true, { sourceFolderId: workId })).toBe(1);
    expect(JSON.parse(inserts[0].requestJson)).toMatchObject({ messageIds: [1], add: ['$flagged'] });
  });

  it.each([
    { role: 'archive', destination: 5, action: 'archiveMessages' },
    { role: 'trash', destination: 6, action: 'destroyMessages' },
    { role: 'junk', destination: 7, action: 'junkMessages' },
  ])('files a cross-folder tag selection to $role with one account-scoped move', async ({ role, destination, action }) => {
    const { mailStore, repo } = await seed();
    const tagId = mailStore.tagViewIdFor('$label2');
    const release = mailStore.bindFolderView(tagId);
    await flush();
    mailStore.setSelection(tagId, new Set([1, 4]));
    const inserts = [];
    repo.insertPendingMutation = async (input) => {
      inserts.push(input);
      return { id: inserts.length };
    };
    repo.runMutation = async () => {
      const moved = [repo._views.get(1).rows[0], repo._views.get(2).rows[0]];
      repo.setView(1, { rows: repo._views.get(1).rows.slice(1), total: 2 });
      repo.setView(2, { rows: [], total: 0 });
      repo.setView(destination, { rows: moved, total: 2 });
      return { attempted: 1, failed: 0, result: { succeededIds: [1, 4] } };
    };
    try {
      expect(await mailStore[action]([1, 4], { sourceFolderId: tagId }))
        .toMatchObject({ succeeded: 2, failed: 0 });
      const moves = inserts.filter((input) => input.mutationType === MUTATION_TYPE.MOVE_TO_FOLDERS);
      expect(moves).toHaveLength(1);
      expect(moves[0].accountId).toBe(1);
      expect(JSON.parse(moves[0].requestJson)).toEqual({
        messageIds: [1, 4], addFolderIds: [destination], replaceExisting: true,
      });
      expect(mailStore.rowsForFolder(tagId).filter(Boolean).map((row) => row.id).sort())
        .toEqual(role === 'archive' ? [1, 4] : []);
      expect(mailStore.tagCounts.get('$label2') ?? 0).toBe(role === 'archive' ? 2 : 0);
      expect(mailStore.selectedIds.size).toBe(0);
      if (role === 'archive') expect(mailStore.notice).toBe('Archived 2 messages');
      if (role === 'junk') {
        expect(inserts.some((input) => input.mutationType === MUTATION_TYPE.SET_KEYWORDS
          && JSON.parse(input.requestJson).add.includes('$junk'))).toBe(true);
        expect(mailStore.notice).toBe('Marked 2 messages as junk');
      }
    } finally { release(); }
  });

  describe.each([
    { action: 'junkMessages', destination: 7 },
    { action: 'destroyMessages', destination: 6 },
  ])('after $action', async ({ action, destination }) => {
    it('advances a checkbox-only tag selection', async () => {
      const { mailStore, repo } = await seed();
      const tagId = mailStore.tagViewIdFor('$label2');
      mailStore.selectFolder(tagId);
      await flush();
      mailStore.setSelection(tagId, new Set([4]));
      expect(mailStore.selectedMessageId).toBeNull();
      repo.runMutation = async () => {
        const moved = repo._views.get(2).rows;
        repo.setView(2, { rows: [], total: 0 });
        repo.setView(destination, { rows: moved, total: 1 });
        return { attempted: 1, failed: 0, result: { succeededIds: [4] } };
      };

      await mailStore[action]([4], { sourceFolderId: tagId });

      expect(mailStore.rowsForFolder(tagId).map((row) => row?.id)).toEqual([1]);
      expect(mailStore.selectedMessageId).toBe(1);
      expect(mailStore.openMessageFolderId).toBe(tagId);
      expect(mailStore.focusedMessageId).toBe(1);
      expect(mailStore.selectedIds.size).toBe(0);
    });

    it('advances the preview in another tag column when message removed', async () => {
      const { mailStore, repo } = await seed();
      repo.setView(1, { rows: [makeRow(1, { keywords_json: '{"$label2":true,"$label3":true}' })], total: 1 });
      repo.setView(2, { rows: [makeRow(4, { keywords_json: '{"$label2":true,"$label3":true}' })], total: 1 });
      const workId = mailStore.tagViewIdFor('$label2');
      const personalId = mailStore.tagViewIdFor('$label3');
      mailStore.selectFolder(workId);
      const release = mailStore.bindFolderView(personalId);
      try {
        await flush();
        mailStore.selectMessage(4, personalId);
        mailStore.setSelection(workId, new Set([4]));
        repo.runMutation = async () => {
          const moved = repo._views.get(2).rows;
          repo.setView(2, { rows: [], total: 0 });
          repo.setView(destination, { rows: moved, total: 1 });
          return { attempted: 1, failed: 0, result: { succeededIds: [4] } };
        };

        await mailStore[action]([4], { sourceFolderId: workId });

        expect(mailStore.rowsForFolder(workId).map((row) => row?.id)).toEqual([1]);
        expect(mailStore.rowsForFolder(personalId).map((row) => row?.id)).toEqual([1]);
        expect(mailStore.selectedMessageId).toBe(1);
        expect(mailStore.openMessageFolderId).toBe(personalId);
      } finally { release(); }
    });

    it('keeps failed tag rows selected after a partial action', async () => {
      const { mailStore, repo } = await seed();
      const tagId = mailStore.tagViewIdFor('$label2');
      mailStore.selectFolder(tagId);
      await flush();
      mailStore.setSelection(tagId, new Set([1, 4]));
      repo.runMutation = async () => {
        repo.setView(2, { rows: [], total: 0 });
        return { attempted: 1, failed: 1, result: { succeededIds: [4] } };
      };
      await expect(mailStore[action]([1, 4], { sourceFolderId: tagId })).rejects.toThrow();
      expect(mailStore.messages.filter(Boolean).map((row) => row.id)).toEqual([1]);
      expect([...mailStore.selectedIds]).toEqual([1]);
    });
  });

  it('keeps the preview and focus after archiving from a tag view', async () => {
    const { mailStore, repo } = await seed();
    const tagId = mailStore.tagViewIdFor('$label2');
    mailStore.selectFolder(tagId);
    await flush();
    mailStore.selectMessage(4, tagId);
    mailStore.setSelection(tagId, new Set([4]));
    repo.runMutation = async () => {
      const moved = repo._views.get(2).rows;
      repo.setView(2, { rows: [], total: 0 });
      repo.setView(5, { rows: moved, total: 1 });
      return { attempted: 1, failed: 0, result: { succeededIds: [4] } };
    };

    await mailStore.archiveMessages([4], { sourceFolderId: tagId });

    expect(mailStore.rowsForFolder(tagId).map((row) => row?.id)).toEqual([4, 1]);
    expect(mailStore.selectedMessageId).toBe(4);
    expect(mailStore.openMessageFolderId).toBe(tagId);
    expect(mailStore.focusedMessageId).toBe(4);
    expect(mailStore.selectedIds.size).toBe(0);
    expect(mailStore.notice).toBe('Archived');
  });

  it('skips Archive-only messages when archiving a tag selection', async () => {
    const archiveOnly = makeRow(1, { keywords_json: '{"$label2":true}' });
    const alsoInInbox = makeRow(2, { keywords_json: '{"$label2":true}' });
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { role: 'archive' }), makeFolder(2, { role: 'inbox' })],
      views: { 1: { rows: [archiveOnly, alsoInInbox], total: 2 }, 2: { rows: [alsoInInbox], total: 1 } },
    });
    const engine = await bootTestEngine();
    try {
      await engine.exec(`
        INSERT INTO accounts (id, server_origin, remote_account_id, created_at, updated_at)
        VALUES (1, 'https://mail.example.com', 'a1', 0, 0);
        INSERT INTO folders (id, account_id, remote_id, name, role, updated_at)
        VALUES (1, 1, 'archive', 'Archive', 'archive', 0), (2, 1, 'inbox', 'Inbox', 'inbox', 0);
        INSERT INTO messages (id, account_id, remote_id, metadata_fetched_at, updated_at)
        VALUES (1, 1, 'e-1', 0, 0), (2, 1, 'e-2', 0, 0);
        INSERT INTO folder_messages (account_id, folder_id, message_id)
        VALUES (1, 1, 1), (1, 1, 2), (1, 2, 2);
      `);
      const handlers = makeHandlers(engine);
      const lookup = vi.fn((accountId, ids, options) =>
        handlers[DB_RPC.MESSAGE_FILTER_EXISTING_IDS]({ accountId, ids, ...options }));
      repo.filterExistingMessageIds = lookup;
      const insert = vi.fn(async (_input: { requestJson: string }) => ({ id: 1 }));
      repo.insertPendingMutation = insert;
      const source = { sourceFolderId: mailStore.tagViewIdFor('$label2') };
      mailStore.selectFolder(source.sourceFolderId);

      expect(await mailStore.archiveMessages([1], source)).toEqual({ succeeded: 0, failed: 0, skipped: 1 });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(insert).not.toHaveBeenCalled();
      expect(mailStore.notice).toBeNull();

      lookup.mockClear();
      expect(await mailStore.archiveMessages([1, 2], source)).toEqual({ succeeded: 1, failed: 0, skipped: 1 });
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(insert).toHaveBeenCalledTimes(1);
      expect(JSON.parse(insert.mock.calls[0][0].requestJson)).toEqual({
        messageIds: [2], addFolderIds: [1], replaceExisting: true,
      });
      expect(mailStore.notice).toBe('Archived');

      await engine.run("UPDATE messages SET scheduled_undo_status = 'pending' WHERE id = 1");
      expect(await mailStore.archiveMessages([1], source)).toEqual({ succeeded: 0, failed: 1, skipped: 0 });
      expect(insert).toHaveBeenCalledTimes(1);
    } finally {
      await engine.close();
    }
  });

  it('refuses a tag filing action without a destination or for scheduled messages', async () => {
    const { mailStore, repo } = await seed();
    const tagId = mailStore.tagViewIdFor('$label2');
    const insert = vi.spyOn(repo, 'insertPendingMutation');
    repo.setFolders([makeFolder(1)]);
    await mailStore.refreshFolders();
    expect(await mailStore.archiveMessages([1], { sourceFolderId: tagId }))
      .toMatchObject({ succeeded: 0, failed: 1 });
    repo.setFolders([makeFolder(1), makeFolder(5, { role: 'archive' })]);
    repo.setView(1, { rows: [makeRow(1, { scheduled_undo_status: 'pending' })], total: 1 });
    await mailStore.refreshFolders();
    expect(await mailStore.archiveMessages([1], { sourceFolderId: tagId }))
      .toMatchObject({ succeeded: 0, failed: 1 });
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses a tag filing destination that does not allow adding messages', async () => {
    const { mailStore, repo } = await seed();
    const tagId = mailStore.tagViewIdFor('$label2');
    const insert = vi.spyOn(repo, 'insertPendingMutation');
    repo.setFolders([makeFolder(1), makeFolder(5, { role: 'archive', may_add_items: 0 })]);
    await mailStore.refreshFolders();

    expect(await mailStore.archiveMessages([1], { sourceFolderId: tagId }))
      .toMatchObject({ succeeded: 0, failed: 1 });
    expect(mailStore.error).toContain('permission');
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses permanent deletion from a tag view', async () => {
    const { mailStore, repo } = await seed();
    const tagId = mailStore.tagViewIdFor('$label2');
    const insert = vi.spyOn(repo, 'insertPendingMutation');

    await mailStore.destroyMessages([1], { sourceFolderId: tagId, permanent: true });

    expect(mailStore.error).toBe("Open the message's folder to delete it.");
    expect(insert).not.toHaveBeenCalled();
  });

  it('counts messages per keyword for the sidebar and reports indexer coverage for the account', async () => {
    const { mailStore, repo } = await seed();
    await mailStore.refreshTagCounts();
    expect(mailStore.tagCounts.get('$label2')).toBe(2);
    expect(mailStore.tagCounts.get('$flagged')).toBe(1);
    expect(mailStore.tagCounts.get('nothing')).toBeUndefined();

    // Every folder is fully covered in this fixture.
    await mailStore.refreshFolders();
    expect(mailStore.tagViewCoverage).toBe(100);
    expect(repo._calls.listMessagesForKeyword ?? 0).toBe(0);
  });

  it('counts a single-page folder toward coverage only once its query view exists', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [
        makeFolder(1, { role: 'inbox', total_emails: 3 }),
        makeFolder(3, { role: null, name: 'Small', total_emails: 3 }),
      ],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();
    // The small folder has no query view yet: the handler reports its
    // total with nothing covered.
    const original = repo.queryViewProgress.bind(repo);
    repo.queryViewProgress = async (params) => (params.folderId === 3
      ? { total: 3, covered: 0, percent: 0 }
      : original(params));
    await mailStore.refreshFolders();

    // 3 of 6 messages indexed; the tree still shows the small folder complete.
    expect(mailStore.tagViewCoverage).toBe(50);
    expect(mailStore.folders.find((f) => f.id === 3)?.index_percent).toBe(100);
  });

  it('renames the open tag view when its definition is renamed', async () => {
    const { mailStore } = await seed();
    const workId = mailStore.tagViewIdFor('$label2');
    mailStore.selectFolder(workId);
    await flush();
    expect(mailStore.currentFolder?.name).toBe('Work');

    const settingsStore = useSettingsStore();
    await settingsStore.update({
      messageTags: settingsStore.get('messageTags').map((tag) => (
        tag.keyword === '$label2' ? { ...tag, name: 'Clients' } : tag
      )),
    });
    expect(mailStore.currentFolder?.name).toBe('Clients');
    expect(mailStore.folderById(workId)?.name).toBe('Clients');
  });

  it('notes when a tag view lists fewer messages than the cache counts, and forgets tag state on reset', async () => {
    const { mailStore, repo } = await seed();
    const workId = mailStore.tagViewIdFor('$label2');
    mailStore.selectFolder(workId);
    await flush();
    expect(mailStore.tagViewTruncation).toBeNull();

    repo.listMessageKeywords = async () => [{ keyword: '$label2', count: 2500 }];
    await mailStore.refreshTagCounts();
    expect(mailStore.tagViewTruncation).toEqual({ shown: 2000, total: 2500 });
    expect(mailStore.folderById(workId)?.total_emails).toBe(2500);

    mailStore.$reset();
    expect(mailStore.tagCounts.size).toBe(0);
    expect(mailStore.tagViewKeyword(workId)).toBeNull();
    // Ids are handed out afresh for the next session.
    expect(mailStore.tagViewIdFor('$flagged')).toBe(workId);
  });
});

describe('whitelistSenders (bulk Not junk)', () => {
  it('rejects Not junk for a shared Junk folder without queueing mutations', async () => {
    const sharedJunk = makeFolder(2, {
      account_id: 2,
      role: 'junk',
      may_remove_items: 1,
      total_emails: 1,
    });
    const row = makeRow(10, {
      account_id: 2,
      from_text: 'Alice <a@x.com>',
      keywords_json: '{"$junk":true}',
    });
    const { mailStore, repo } = await setupStore({
      folders: [sharedJunk],
      views: { 2: { rows: [row], total: 1 } },
    });
    await flush();
    mailStore.selectFolder(sharedJunk.id);
    await flush();
    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 1 };
    };

    const result = await mailStore.whitelistSenders([row.id]);

    expect(result).toEqual({ succeeded: 0, failed: 1, skipped: 0 });
    expect(insertCalls).toEqual([]);
    expect(mailStore.error).toBe(
      'Not junk is available only for your primary account.',
    );
  });

  it('de-dupes senders into one trust mutation, batches the keyword rescue, and moves the batch', async () => {
    const inbox = makeFolder(1, { role: 'inbox', may_add_items: 1 });
    const junk = makeFolder(2, { role: 'junk', may_remove_items: 1, total_emails: 3 });
    const rows = [
      makeRow(10, { from_text: 'Alice <a@x.com>', keywords_json: '{"$junk":true}' }),
      makeRow(11, { from_text: 'a@x.com', keywords_json: '{"$junk":true}' }),
      makeRow(12, { from_text: 'Bob <b@y.com>', keywords_json: '{"$junk":true}' }),
    ];
    const { mailStore, repo } = await setupStore({
      folders: [inbox, junk],
      views: { 1: { rows: [], total: 0 }, 2: { rows, total: 3 } },
    });
    await flush();

    mailStore.selectFolder(junk.id);
    await flush();
    expect(mailStore.currentFolder?.role).toBe('junk');

    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 100 + insertCalls.length };
    };
    let keywordBatch = null;
    repo.replaceMessageKeywordsMany = async (items) => {
      keywordBatch = items;
      return { ok: true, applied: items.length };
    };

    const result = await mailStore.whitelistSenders([10, 11, 12]);
    await flush();

    expect(result.succeeded).toBe(3);

    const byType = (type) => insertCalls.filter((c) => c.mutationType === type);

    // One trust mutation carrying the two unique senders (deduped).
    const trust = byType(MUTATION_TYPE.WHITELIST_SENDER);
    expect(trust).toHaveLength(1);
    expect(trust[0].targetMessageId).toBeNull();
    expect(JSON.parse(trust[0].requestJson).senders.map((s) => s.email))
      .toEqual(['a@x.com', 'b@y.com']);

    // One batched keyword rescue across all three messages.
    expect(keywordBatch).toHaveLength(3);
    const setKw = byType(MUTATION_TYPE.SET_KEYWORDS);
    expect(setKw).toHaveLength(1);
    expect(JSON.parse(setKw[0].requestJson)).toMatchObject({
      messageIds: [10, 11, 12],
      add: ['$notjunk'],
      remove: ['$junk'],
    });

    // One move into the Inbox.
    expect(byType(MUTATION_TYPE.MOVE_TO_FOLDERS)).toHaveLength(1);

    // Rows leave the Junk view and a success notice names the senders.
    expect(mailStore.messages.map((r) => r?.id)).toEqual([]);
    expect(mailStore.notice).toBe('Whitelisted 2 senders — moved 3 messages to Inbox');
  });
});

describe('junkMessages (mark as junk)', () => {
  it('batches the keyword flag and moves the batch to the Junk folder', async () => {
    const inbox = makeFolder(1, { role: 'inbox', may_remove_items: 1, total_emails: 2 });
    const junk = makeFolder(2, { role: 'junk', may_add_items: 1 });
    const rows = [
      makeRow(10, { keywords_json: '{"$notjunk":true}' }),
      makeRow(11, { keywords_json: '{}' }),
    ];
    const { mailStore, repo } = await setupStore({
      folders: [inbox, junk],
      views: { 1: { rows, total: 2 }, 2: { rows: [], total: 0 } },
    });
    await flush();

    mailStore.selectFolder(inbox.id);
    await flush();

    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 100 + insertCalls.length };
    };
    let keywordBatch = null;
    repo.replaceMessageKeywordsMany = async (items) => {
      keywordBatch = items;
      return { ok: true, applied: items.length };
    };

    const result = await mailStore.junkMessages([10, 11]);
    await flush();

    expect(result.succeeded).toBe(2);

    const byType = (type) => insertCalls.filter((c) => c.mutationType === type);

    // No sender trust is touched when marking as junk.
    expect(byType(MUTATION_TYPE.WHITELIST_SENDER)).toHaveLength(0);

    // One batched keyword flag across both messages, $notjunk dropped.
    expect(keywordBatch).toHaveLength(2);
    expect(keywordBatch[0].keywords).toContain('$junk');
    expect(keywordBatch[0].keywords).not.toContain('$notjunk');
    const setKw = byType(MUTATION_TYPE.SET_KEYWORDS);
    expect(setKw).toHaveLength(1);
    expect(JSON.parse(setKw[0].requestJson)).toMatchObject({
      messageIds: [10, 11],
      add: ['$junk'],
      remove: ['$notjunk'],
    });

    // One move into the Junk folder.
    expect(byType(MUTATION_TYPE.MOVE_TO_FOLDERS)).toHaveLength(1);

    // Rows leave the current view and a success notice is shown.
    expect(mailStore.messages.map((r) => r?.id)).toEqual([]);
    expect(mailStore.notice).toBe('Marked 2 messages as junk');
  });

  it('surfaces an error when no junk folder is configured', async () => {
    const inbox = makeFolder(1, { role: 'inbox', total_emails: 1 });
    const { mailStore } = await setupStore({
      folders: [inbox],
      views: { 1: { rows: [makeRow(10)], total: 1 } },
    });
    await flush();

    const result = await mailStore.junkMessages([10]);

    expect(result).toEqual({ succeeded: 0, failed: 0, skipped: 0 });
    expect(mailStore.error).toBe('No junk folder is configured.');
  });
});

describe('cancelScheduledSends (Scheduled folder bulk delete)', () => {
  function seedScheduled() {
    const scheduled = makeFolder(2, { role: 'scheduled', may_remove_items: 1, total_emails: 2 });
    const rows = [
      makeRow(10, { scheduled_undo_status: 'pending' }),
      makeRow(11, { scheduled_undo_status: 'pending' }),
    ];
    return { scheduled, rows };
  }

  it('enqueues one durable cancel per message, clears the selection, and reports the batch', async () => {
    const { scheduled, rows } = seedScheduled();
    const { mailStore, repo } = await setupStore({
      folders: [scheduled],
      views: { 2: { rows, total: 2 } },
    });
    await flush();
    mailStore.selectFolder(scheduled.id);
    await flush();
    mailStore.selectedIds = new Set([10, 11]);

    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 100 + insertCalls.length };
    };
    const runCalls = [];
    repo.runMutation = async (_accountId, mutationId) => {
      runCalls.push(mutationId);
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    const result = await mailStore.cancelScheduledSends([10, 11]);

    expect(result).toEqual({ succeeded: 2, failed: 0 });
    expect(insertCalls.map((c) => c.mutationType))
      .toEqual([MUTATION_TYPE.CANCEL_SCHEDULED_SEND, MUTATION_TYPE.CANCEL_SCHEDULED_SEND]);
    expect(insertCalls.map((c) => c.targetMessageId)).toEqual([10, 11]);
    expect(insertCalls.map((c) => JSON.parse(c.requestJson))).toEqual([
      { messageId: 10 },
      { messageId: 11 },
    ]);
    expect(runCalls).toEqual([101, 102]);
    expect(mailStore.selectedIds.size).toBe(0);
    expect(mailStore.notice).toBe('Sending canceled for 2 messages. They are back in Drafts.');
    expect(mailStore.error).toBeNull();
  });

  it('never routes a pending send through destroyMessages', async () => {
    const { scheduled, rows } = seedScheduled();
    const trash = makeFolder(3, { role: 'trash', may_add_items: 1 });
    const { mailStore, repo } = await setupStore({
      folders: [scheduled, trash],
      views: { 2: { rows, total: 2 } },
    });
    await flush();
    mailStore.selectFolder(scheduled.id);
    await flush();
    repo.insertPendingMutation = vi.fn(async () => ({ id: 1 }));

    await mailStore.destroyMessages([10, 11]);

    expect(repo.insertPendingMutation).not.toHaveBeenCalled();
    expect(mailStore.error).toBe('Scheduled messages can’t be deleted. Cancel the send instead.');
  });

  it('deletes mail in the Scheduled folder whose send is not pending', async () => {
    // A sent message another client put back into Scheduled, and a row
    // whose filing handoff is in flight: neither holds a submission the
    // delete could strand, so the folder itself blocks nothing.
    const scheduled = makeFolder(2, { role: 'scheduled', may_remove_items: 1, total_emails: 2 });
    const trash = makeFolder(3, { role: 'trash', may_add_items: 1 });
    const rows = [
      makeRow(10, { scheduled_undo_status: null }),
      makeRow(11, { scheduled_undo_status: 'final' }),
    ];
    const { mailStore, repo } = await setupStore({
      folders: [scheduled, trash],
      views: { 2: { rows, total: 2 } },
    });
    await flush();
    mailStore.selectFolder(scheduled.id);
    await flush();
    const inserted = [];
    repo.insertPendingMutation = async (input) => {
      inserted.push(input);
      return { id: 100 + inserted.length };
    };

    await mailStore.destroyMessages([10, 11]);

    expect(mailStore.error).toBeNull();
    expect(inserted).toHaveLength(1);
    expect(inserted[0].mutationType).toBe(MUTATION_TYPE.MOVE_TO_FOLDERS);
    expect(JSON.parse(inserted[0].requestJson)).toEqual({
      messageIds: [10, 11], addFolderIds: [trash.id], removeFolderIds: [scheduled.id],
    });
    expect(mailStore.messages.map((row) => row?.id)).toEqual([]);
  });

  it('surfaces the precise rejection for a lone failure and a tally for a mixed batch', async () => {
    const { scheduled, rows } = seedScheduled();
    const { mailStore, repo } = await setupStore({
      folders: [scheduled],
      views: { 2: { rows, total: 2 } },
    });
    await flush();
    mailStore.selectFolder(scheduled.id);
    await flush();

    let nextId = 0;
    repo.insertPendingMutation = async () => ({ id: ++nextId });
    repo.runMutation = async (_accountId, mutationId) => (
      mutationId % 2 === 1
        ? { attempted: 1, succeeded: 0, failed: 1 }
        : { attempted: 1, succeeded: 1, failed: 0 }
    );
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({
        type: 'scheduleAlreadySent',
        description: 'This message was already sent and can no longer be canceled.',
      }),
    });

    expect(await mailStore.cancelScheduledSends([10])).toEqual({ succeeded: 0, failed: 1 });
    expect(mailStore.error).toBe('This message was already sent and can no longer be canceled.');

    mailStore.error = null;
    expect(await mailStore.cancelScheduledSends([10, 11])).toEqual({ succeeded: 1, failed: 1 });
    expect(mailStore.error).toBe(
      'Could not cancel 1 of 2 scheduled sends yet; they will keep retrying in the background.',
    );
  });
});

describe('successor selection after removal', () => {
  it('selects the next message after deleting the previewed row', async () => {
    const inbox = makeFolder(1, { total_emails: 3 });
    const trash = makeFolder(2, { role: 'trash' });
    const { mailStore } = await setupStore({
      folders: [inbox, trash],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();

    mailStore.selectMessage(2);
    await flush();

    await mailStore.destroyMessage(2);
    await flush();

    expect(mailStore.messages.map((row) => row?.id)).toEqual([1, 3]);
    expect(mailStore.selectedMessageId).toBe(3);
  });

  it('falls back to the previous message when deleting the tail row', async () => {
    const inbox = makeFolder(1, { total_emails: 3 });
    const trash = makeFolder(2, { role: 'trash' });
    const { mailStore } = await setupStore({
      folders: [inbox, trash],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();

    mailStore.selectMessage(3);
    await flush();

    await mailStore.destroyMessage(3);
    await flush();

    expect(mailStore.messages.map((row) => row?.id)).toEqual([1, 2]);
    expect(mailStore.selectedMessageId).toBe(2);
  });

  it('selects the row that shifts into place after moving checkbox-selected rows', async () => {
    const inbox = makeFolder(1, { total_emails: 4, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', may_add_items: 1 });
    const { mailStore } = await setupStore({
      folders: [inbox, archive],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3), makeRow(4)], total: 4 } },
    });
    await flush();

    mailStore.selectedIds = new Set([2, 3]);

    await mailStore.moveMessages([2, 3], archive.id);
    await flush();

    expect(mailStore.messages.map((row) => row?.id)).toEqual([1, 4]);
    expect(mailStore.selectedIds.size).toBe(0);
    expect(mailStore.selectedMessageId).toBe(4);
  });
});

describe('focusedMessageId (keyboard cursor)', () => {
  it('couples the cursor to the preview on selectMessage and clears it on deselect', async () => {
    const inbox = makeFolder(1, { total_emails: 3 });
    const { mailStore } = await setupStore({
      folders: [inbox],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();

    mailStore.selectMessage(2);
    expect(mailStore.focusedMessageId).toBe(2);

    mailStore.selectMessage(null);
    expect(mailStore.focusedMessageId).toBeNull();
  });

  it('advances the cursor to the successor row after a delete', async () => {
    const inbox = makeFolder(1, { total_emails: 3 });
    const trash = makeFolder(2, { role: 'trash' });
    const { mailStore } = await setupStore({
      folders: [inbox, trash],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();

    mailStore.selectMessage(2);
    await flush();
    await mailStore.destroyMessage(2);
    await flush();

    expect(mailStore.selectedMessageId).toBe(3);
    expect(mailStore.focusedMessageId).toBe(3);
  });
});

describe('moveMessages', () => {
  it('rejects actions targeting a scheduled row exposed through another mailbox', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', may_add_items: 1 });
    const trash = makeFolder(3, { role: 'trash', may_add_items: 1 });
    const junk = makeFolder(4, { role: 'junk', may_add_items: 1 });
    const scheduled = makeRow(7, {
      scheduled_submission_remote_id: 'sub-7',
      scheduled_undo_status: 'pending',
    });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive, trash, junk],
      views: { 1: { rows: [scheduled], total: 1 } },
    });
    mailStore.selectFolder(inbox.id);
    await flush();
    repo.insertPendingMutation = vi.fn(async () => ({ id: 1 }));

    await mailStore.destroyMessages([scheduled.id]);
    expect(mailStore.error).toContain('Scheduled messages');
    await expect(mailStore.moveMessages([scheduled.id], archive.id))
      .rejects.toThrow('Scheduled messages');
    await expect(mailStore.junkMessages([scheduled.id])).resolves.toEqual({
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });
    expect(repo.insertPendingMutation).not.toHaveBeenCalled();
  });

  it('refetches a previously visited destination folder after moving a message into it', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', total_emails: 1, may_add_items: 1 });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: {
        1: { rows: [makeRow(7)], total: 1 },
        2: { rows: [makeRow(8)], total: 1 },
      },
    });
    await flush();

    mailStore.selectFolder(archive.id);
    await flush();
    expect(mailStore.messages.map((row) => row?.id)).toEqual([8]);

    mailStore.selectFolder(inbox.id);
    await flush();

    repo.runMutation = async () => {
      repo.setView(1, { rows: [], total: 0 });
      repo.setView(2, {
        rows: [makeRow(7), makeRow(8)],
        total: 2,
        stale: true,
      });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };
    let destinationFetches = 0;
    const originalEnsure = repo.ensureFolderWindow;
    repo.ensureFolderWindow = async (accountId, folderId, range) => {
      if (Number(folderId) === archive.id) destinationFetches += 1;
      return originalEnsure(accountId, folderId, range);
    };

    await mailStore.moveMessages([7], archive.id);
    mailStore.selectFolder(archive.id);
    await flush();

    expect(destinationFetches).toBeGreaterThan(0);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([7, 8]);
  });

  it('refetches a revisited folder when the persisted query view is marked stale', async () => {
    const inbox = makeFolder(1, { total_emails: 1 });
    const archive = makeFolder(2, { role: 'archive', total_emails: 1 });
    const archiveView: any = { rows: [makeRow(8)], total: 1 };
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: archiveView,
      },
    });
    await flush();

    mailStore.selectFolder(archive.id);
    await flush();
    expect(mailStore.messages.map((row) => row?.id)).toEqual([8]);

    mailStore.selectFolder(inbox.id);
    await flush();

    archiveView.stale = true;
    archiveView.onEnsureWindow = () => {
      archiveView.rows = [makeRow(7), makeRow(8)];
      archiveView.total = 2;
    };

    mailStore.selectFolder(archive.id);
    await flush();

    expect(mailStore.messages.map((row) => row?.id)).toEqual([7, 8]);
  });

  it('queues a moveToFolders mutation for the current source folder and clears moved selection state', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', may_add_items: 1 });
    const row = makeRow(7);
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: { 1: { rows: [row], total: 1 } },
    });
    await flush();
    expect(mailStore.currentFolderId).toBe(1);
    expect(mailStore.canMoveToFolder(2)).toBe(true);

    const insertCalls = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 42 };
    };
    const runCalls = [];
    repo.runMutation = async (accountId, mutationId) => {
      runCalls.push({ accountId, mutationId });
      repo.setView(1, { rows: [], total: 0 });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    mailStore.selectedIds = new Set([7]);
    mailStore.selectMessage(7);
    await flush();

    const result = await mailStore.moveMessages([7], 2);

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0].mutationType).toBe('moveToFolders');
    expect(insertCalls[0].targetMessageId).toBe(7);
    expect(JSON.parse(insertCalls[0].requestJson)).toEqual({
      messageIds: [7],
      addFolderIds: [2],
      removeFolderIds: [1],
    });
    expect(runCalls).toEqual([{ accountId: 1, mutationId: 42 }]);
    expect(mailStore.selectedIds.size).toBe(0);
    expect(mailStore.selectedMessageId).toBeNull();
  });

  it('moves from a closed source folder without touching the open folder rows', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1, may_add_items: 1 });
    const needsReply = makeFolder(3, {
      name: 'Needs Reply', total_emails: 1, may_remove_items: 1, may_add_items: 1,
    });
    const archive = makeFolder(2, { role: 'archive', may_add_items: 1 });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, needsReply, archive],
      views: {
        1: { rows: [makeRow(7)], total: 1 },
        3: { rows: [makeRow(9)], total: 1 },
      },
    });
    await flush();
    expect(mailStore.currentFolderId).toBe(1);

    // Validation runs against the named source: the open Inbox is a
    // valid target for a drag from Needs Reply, and Needs Reply itself
    // is not.
    expect(mailStore.transferModeForFolder(1, 3)).toBe('move');
    expect(mailStore.transferModeForFolder(3, 3)).toBeNull();
    expect(mailStore.canMoveToFolder(2, 3)).toBe(true);

    let inserted;
    repo.insertPendingMutation = async (input) => {
      inserted = input;
      return { id: 77 };
    };
    repo.runMutation = async () => {
      repo.setView(3, { rows: [], total: 0 });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };
    mailStore.selectMessage(7);
    await flush();

    const result = await mailStore.moveMessages([9], 2, { sourceFolderId: 3 });

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(inserted.mutationType).toBe('moveToFolders');
    expect(JSON.parse(inserted.requestJson)).toEqual({
      messageIds: [9],
      addFolderIds: [2],
      removeFolderIds: [3],
    });
    // The open folder's painted rows and selection are untouched.
    expect(mailStore.messages.map((row) => row?.id)).toEqual([7]);
    expect(mailStore.selectedMessageId).toBe(7);
  });

  it('repaints the open folder after a closed-source move lands in it', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1, may_add_items: 1 });
    const needsReply = makeFolder(3, {
      name: 'Needs Reply', total_emails: 1, may_remove_items: 1, may_add_items: 1,
    });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, needsReply],
      views: {
        1: { rows: [makeRow(7)], total: 1 },
        3: { rows: [makeRow(9)], total: 1 },
      },
    });
    await flush();
    repo.insertPendingMutation = async () => ({ id: 78 });
    repo.runMutation = async () => {
      repo.setView(3, { rows: [], total: 0 });
      repo.setView(1, { rows: [makeRow(9), makeRow(7)], total: 2, stale: true });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    await mailStore.moveMessages([9], 1, { sourceFolderId: 3 });
    await flush();

    expect(mailStore.messages.map((row) => row?.id)).toEqual([9, 7]);
    expect(mailStore.totalForFolder).toBe(2);
  });

  describe('bulk actions against a closed source folder', () => {
    async function setupClosedSource() {
      const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1, may_add_items: 1 });
      const needsReply = makeFolder(3, {
        name: 'Needs Reply', total_emails: 2, may_remove_items: 1, may_add_items: 1,
      });
      const archive = makeFolder(2, { role: 'archive', may_add_items: 1 });
      const junk = makeFolder(4, { role: 'junk', may_add_items: 1 });
      const trash = makeFolder(5, { role: 'trash', may_add_items: 1 });
      const closedRows = [
        makeRow(9, { is_seen: 1, keywords_json: '{"$seen":true}' }),
        makeRow(10, { is_seen: 0 }),
      ] as any[];
      const { mailStore, repo } = await setupStore({
        folders: [inbox, needsReply, archive, junk, trash],
        views: {
          1: { rows: [makeRow(7)], total: 1 },
          3: { rows: closedRows, total: 2 },
        },
      });
      await flush();
      expect(mailStore.currentFolderId).toBe(1);
      const inserted: any[] = [];
      repo.insertPendingMutation = async (input) => {
        inserted.push(input);
        return { id: 100 + inserted.length };
      };
      const keywordWrites: any[] = [];
      repo.replaceMessageKeywordsMany = async (items) => {
        keywordWrites.push(items);
        return { ok: true, applied: items.length };
      };
      return {
        mailStore, repo, inserted, keywordWrites, closedRows,
      };
    }

    it('archiveMessages moves out of the named source, leaving the open folder alone', async () => {
      const { mailStore, inserted } = await setupClosedSource();
      const result = await mailStore.archiveMessages([9, 10], { sourceFolderId: 3 });
      expect(result).toEqual({ succeeded: 2, failed: 0, skipped: 0 });
      expect(inserted).toHaveLength(1);
      expect(JSON.parse(inserted[0].requestJson)).toEqual({
        messageIds: [9, 10], addFolderIds: [2], removeFolderIds: [3],
      });
      expect(mailStore.messages.map((row) => row?.id)).toEqual([7]);
      expect(mailStore.notice).toBe('Archived 2 messages');
    });

    it('destroyMessages trashes from the named source rather than the open folder', async () => {
      const { mailStore, inserted } = await setupClosedSource();
      await mailStore.destroyMessages([9], { sourceFolderId: 3 });
      expect(inserted).toHaveLength(1);
      expect(inserted[0].mutationType).toBe('moveToFolders');
      expect(JSON.parse(inserted[0].requestJson)).toEqual({
        messageIds: [9], addFolderIds: [5], removeFolderIds: [3],
      });
      expect(mailStore.messages.map((row) => row?.id)).toEqual([7]);
    });

    it('junkMessages flags the caller\'s rows and moves them out of the named source', async () => {
      const {
        mailStore, inserted, keywordWrites, closedRows,
      } = await setupClosedSource();
      const result = await mailStore.junkMessages([9, 10], { sourceFolderId: 3, rows: closedRows });
      expect(result).toEqual({ succeeded: 2, failed: 0, skipped: 0 });
      expect(keywordWrites[0].map((item) => item.messageId)).toEqual([9, 10]);
      expect(JSON.parse(keywordWrites[0][0].keywordsJson)).toEqual({ $seen: true, $junk: true });
      expect(inserted.map((m) => m.mutationType)).toEqual(['setKeywords', 'moveToFolders']);
      expect(JSON.parse(inserted[1].requestJson)).toEqual({
        messageIds: [9, 10], addFolderIds: [4], removeFolderIds: [3],
      });
    });

    it('junkMessages without the rows skips ids the open list does not hold', async () => {
      const { mailStore, inserted } = await setupClosedSource();
      const result = await mailStore.junkMessages([9], { sourceFolderId: 3 });
      expect(result).toEqual({ succeeded: 0, failed: 0, skipped: 1 });
      expect(inserted).toHaveLength(0);
    });

    it('markManySeen flips rows the open list does not hold when the caller passes them', async () => {
      const {
        mailStore, inserted, keywordWrites, closedRows,
      } = await setupClosedSource();
      // Without the rows the store cannot tell 9 is read: nothing to do.
      expect(await mailStore.markManySeen([9], false)).toBe(0);

      expect(await mailStore.markManySeen([9, 10], false, { rows: closedRows })).toBe(1);
      expect(keywordWrites[0]).toEqual([
        { messageId: 9, keywords: [], keywordsJson: '{}' },
      ]);
      expect(JSON.parse(inserted[0].requestJson)).toEqual({ messageIds: [9], add: [], remove: ['$seen'] });

      expect(await mailStore.markManySeen([9, 10], true, { rows: closedRows })).toBe(1);
      expect(JSON.parse(inserted[1].requestJson)).toEqual({ messageIds: [10], add: ['$seen'], remove: [] });
    });
  });

  it('does not compact the folder the user switched to while the move was in flight', async () => {
    // Move 7 out of the open Inbox, then open Blocked before the server
    // answers. The completion must finalize against the source folder,
    // not splice 7 out of Blocked, which is where it now lives.
    const inbox = makeFolder(1, { total_emails: 2, may_remove_items: 1, may_add_items: 1 });
    const blocked = makeFolder(3, {
      name: 'Blocked', total_emails: 1, may_remove_items: 1, may_add_items: 1,
    });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, blocked],
      views: {
        1: { rows: [makeRow(7), makeRow(8)], total: 2 },
        3: { rows: [makeRow(9)], total: 1 },
      },
    });
    await flush();
    expect(mailStore.messages.map((row) => row?.id)).toEqual([7, 8]);

    let resolveMutation: (value: any) => void = () => {};
    repo.insertPendingMutation = async () => ({ id: 90 });
    repo.runMutation = () => new Promise((resolveRun) => { resolveMutation = resolveRun; });

    const move = mailStore.moveMessages([7], 3);
    await flush();
    mailStore.selectFolder(3);
    await flush();
    expect(mailStore.currentFolderId).toBe(3);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([9]);

    // The outbox lands the move: 7 leaves the Inbox view and joins Blocked.
    repo.setView(1, { rows: [makeRow(8)], total: 1 });
    repo.setView(3, { rows: [makeRow(7), makeRow(9)], total: 2, stale: true });
    resolveMutation({ attempted: 1, succeeded: 1, failed: 0 });
    const result = await move;
    await flush();

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(mailStore.messages.map((row) => row?.id)).toEqual([7, 9]);
    expect(mailStore.totalForFolder).toBe(2);
  });

  it('queues cross-account drops as copies and preserves source selection', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_read_items: 1 });
    const shared = makeFolder(30, {
      account_id: 2,
      name: 'Shared Team',
      rights_json: JSON.stringify({ mayAddItems: true }),
    });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, shared],
      views: { 1: { rows: [makeRow(7)], total: 1 } },
    });
    await flush();
    let inserted;
    repo.insertPendingMutation = async (input) => {
      inserted = input;
      return { id: 51 };
    };
    repo.runMutation = async () => ({ attempted: 1, succeeded: 1, failed: 0 });
    mailStore.selectedIds = new Set([7]);
    mailStore.selectMessage(7);

    expect(mailStore.transferModeForFolder(30)).toBe('copy');
    const result = await mailStore.moveMessages([7], 30);

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(inserted.accountId).toBe(1);
    expect(inserted.mutationType).toBe(MUTATION_TYPE.COPY_TO_FOLDERS);
    expect(JSON.parse(inserted.requestJson)).toEqual({
      messageIds: [7],
      addFolderIds: [30],
    });
    expect(mailStore.messages.map((message) => message?.id)).toEqual([7]);
    expect(mailStore.selectedIds.has(7)).toBe(true);
    expect(mailStore.selectedMessageId).toBe(7);
  });

  it('skips drops onto the current folder without enqueueing a mutation', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1, may_add_items: 1 });
    const { mailStore, repo } = await setupStore({
      folders: [inbox],
      views: { 1: { rows: [makeRow(7)], total: 1 } },
    });
    await flush();
    let insertCalls = 0;
    repo.insertPendingMutation = async () => {
      insertCalls += 1;
      return { id: 1 };
    };

    const result = await mailStore.moveMessages([7], 1);

    expect(result).toEqual({ succeeded: 0, failed: 0, skipped: 1 });
    expect(insertCalls).toBe(0);
    expect(mailStore.canMoveToFolder(1)).toBe(false);
  });

  it('rejects folders that cannot accept added messages', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1 });
    const locked = makeFolder(2, { role: 'archive', may_add_items: 0 });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, locked],
      views: { 1: { rows: [makeRow(7)], total: 1 } },
    });
    await flush();
    let insertCalls = 0;
    repo.insertPendingMutation = async () => {
      insertCalls += 1;
      return { id: 1 };
    };

    await expect(mailStore.moveMessages([7], 2))
      .rejects.toThrow('Cannot move messages into that folder.');
    expect(insertCalls).toBe(0);
    expect(mailStore.canMoveToFolder(2)).toBe(false);
  });

  it('queues one semantic bulk move and leaves wire chunking to the backend', async () => {
    const inbox = makeFolder(1, { total_emails: 750, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', name: 'Archive', may_add_items: 1 });
    const ids = Array.from({ length: 750 }, (_, i) => i + 1);
    const rows = ids.map((id) => makeRow(id));
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: { 1: { rows, total: 750 } },
    });
    await flush();

    const insertCalls: any[] = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 100 + insertCalls.length };
    };
    const observedProgress: Array<{ active: boolean; completed: number; total: number; label: string }> = [];
    repo.runMutation = async (_accountId, _mutationId) => {
      const snap = mailStore.bulkOperation;
      observedProgress.push({
        active: snap.active,
        completed: snap.completed,
        total: snap.total,
        label: snap.label,
      });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    const result = await mailStore.moveMessages(ids, archive.id);

    expect(result.succeeded).toBe(750);
    expect(insertCalls).toHaveLength(1);
    expect(JSON.parse(insertCalls[0].requestJson).messageIds).toHaveLength(750);
    expect(observedProgress[0]).toMatchObject({
      active: true,
      completed: 0,
      total: 750,
      label: 'Moving messages to Archive',
    });
    // Overlay clears once the operation finishes.
    expect(mailStore.bulkOperation.active).toBe(false);
    expect(mailStore.bulkOperation.total).toBe(0);
  });

  it('does not show the overlay for selections at or below the chunk size', async () => {
    const inbox = makeFolder(1, { total_emails: 500, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', name: 'Archive', may_add_items: 1 });
    const ids = Array.from({ length: 500 }, (_, i) => i + 1);
    const rows = ids.map((id) => makeRow(id));
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: { 1: { rows, total: 500 } },
    });
    await flush();

    const observedActive: boolean[] = [];
    repo.insertPendingMutation = async () => ({ id: 1 });
    repo.runMutation = async () => {
      observedActive.push(mailStore.bulkOperation.active);
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    await mailStore.moveMessages(ids, archive.id);

    // 500 fits in one chunk; the overlay must stay quiet to avoid
    // flashing for a single-shot operation that finishes in one
    // round trip.
    expect(observedActive).toEqual([false]);
    expect(mailStore.bulkOperation.active).toBe(false);
  });

  it('stops bulk move on first chunk failure and reports partial progress', async () => {
    const inbox = makeFolder(1, { total_emails: 750, may_remove_items: 1 });
    const archive = makeFolder(2, { role: 'archive', name: 'Archive', may_add_items: 1 });
    const ids = Array.from({ length: 750 }, (_, i) => i + 1);
    const rows = ids.map((id) => makeRow(id));
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: { 1: { rows, total: 750 } },
    });
    await flush();

    const insertCalls: any[] = [];
    repo.insertPendingMutation = async (input) => {
      insertCalls.push(input);
      return { id: 100 + insertCalls.length };
    };
    let runCount = 0;
    repo.runMutation = async () => {
      runCount += 1;
      return {
        attempted: 1,
        succeeded: 0,
        failed: 1,
        result: { succeededIds: ids.slice(0, 500) },
      };
    };
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({ type: 'requestTooLarge' }),
    });

    await expect(mailStore.moveMessages(ids, archive.id)).rejects.toThrow(
      /requestTooLarge.*500 of 750 succeeded/,
    );

    expect(mailStore.messages.filter(Boolean)).toHaveLength(0);
    expect(mailStore.totalForFolder).toBe(250);
    expect(runCount).toBe(1);
    expect(insertCalls).toHaveLength(1);
    expect(JSON.parse(insertCalls[0].requestJson).messageIds).toHaveLength(750);
    expect(mailStore.bulkOperation.active).toBe(false);
  });
});

describe('refresh button (nuke and rebuild)', () => {
  it('keeps the rebuilt folder extent visible when the first cache read fails', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 3 })],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();
    expect(mailStore.selectedMessageId).toBeNull();
    repo.ensureFolderWindow = async () => ({ total: 2, fetched: 2 });
    repo.listMessagesForView = vi.fn().mockRejectedValue(new Error('cache read failed'));
    const loggedError = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await mailStore.refresh();
      await flush();

      expect(mailStore.messages).toEqual([]);
      expect(mailStore.totalForFolder).toBe(2);
      expect(mailStore.error).toBe('cache read failed');
      expect(mailStore.isLoading).toBe(false);
      expect(loggedError).toHaveBeenCalled();
    } finally {
      loggedError.mockRestore();
    }
  });

  it('wipes the local view, re-syncs from the server, and shows the spinner while running', async () => {
    // Simulate a desynced cache: locally we believe there are 3 rows
    // but the server actually has 1. After refresh, the local view
    // should match the server (1 row) and isLoading must have flipped
    // true during the run so the toolbar spinner renders.
    const folder = makeFolder(1, { total_emails: 3 });
    const view = {
      rows: [makeRow(1), makeRow(2), makeRow(3)],
      total: 3,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(mailStore.messages.map((m) => m.id)).toEqual([1, 2, 3]);

    // Server now reports only one row at position 0. resetViewForFolder
    // (mocked to clear view.rows and view.total) simulates the FK
    // cascade dropping query_view_items; then ensureFolderWindow
    // populates the new authoritative state. We also use the
    // ensureFolderWindow stub as a sampling point to snapshot
    // isLoading mid-flight, so the test can prove the spinner state
    // gets set during the operation and not just before / after.
    let ensureCallCount = 0;
    let isLoadingDuringEnsure = null;
    repo.ensureFolderWindow = async (_accountId, folderId) => {
      ensureCallCount += 1;
      isLoadingDuringEnsure = mailStore.isLoading;
      const v = repo._views.get(folderId);
      if (v) {
        v.rows = [makeRow(99)];
        v.total = 1;
      }
      return { total: 1, fetched: 1 };
    };

    // isLoading starts false on a cached folder; refresh must flip it
    // before awaiting any RPC so the toolbar spinner appears.
    expect(mailStore.isLoading).toBe(false);
    await mailStore.refresh();
    await flush();

    expect((repo._calls as any).resetViewForFolder).toBe(1);
    expect(ensureCallCount).toBeGreaterThanOrEqual(1);
    expect(isLoadingDuringEnsure).toBe(true);
    expect(mailStore.messages.map((m) => m?.id)).toEqual([99]);
    expect(mailStore.totalForFolder).toBe(1);
    expect(mailStore.isLoading).toBe(false);
  });

  it('re-selects the previously open message when it survives the refresh', async () => {
    const folder = makeFolder(1, { total_emails: 250 });
    const view = {
      rows: Array.from({ length: 250 }, (_, index) => makeRow(index + 1)),
      total: 250,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    await mailStore.ensureLoaded(149, 150);
    await flush();

    mailStore.selectMessage(150);
    await flush();
    expect(mailStore.selectedMessageId).toBe(150);

    let emptyViewReadsFromResetBroadcast = 0;
    const originalListMessagesForView = repo.listMessagesForView;
    repo.listMessagesForView = async (args) => {
      const v = repo._views.get(args.folderId);
      if ((v?.rows ?? []).length === 0) emptyViewReadsFromResetBroadcast += 1;
      return originalListMessagesForView(args);
    };
    repo.resetViewForFolder = async (_accountId, folderId) => {
      const v = repo._views.get(folderId);
      if (v) {
        v.rows = [];
        v.total = 0;
      }
      repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
      return { deleted: 1 };
    };

    repo.ensureFolderWindow = async (_accountId, folderId, range: any = {}) => {
      const v = repo._views.get(folderId);
      if (!v) return { total: 0, fetched: 0 };
      v.total = 250;
      if (range.anchor === 'e-150') {
        v.rows[149] = makeRow(150, { subject: 'Subject 150 refreshed' });
        return {
          total: 250,
          fetched: 1,
          position: 149,
          ids: ['e-150'],
        };
      }
      const offset = range.offset ?? 0;
      const limit = range.limit ?? 100;
      for (let i = offset; i < Math.min(offset + limit, 100); i += 1) {
        v.rows[i] = makeRow(i + 1);
      }
      return {
        total: 250,
        fetched: Math.min(limit, 100 - offset),
        position: offset,
        ids: v.rows.slice(offset, offset + limit).filter(Boolean).map((row) => row.remote_id),
      };
    };

    await mailStore.refresh();
    await flush();

    expect(mailStore.selectedMessageId).toBe(150);
    expect(mailStore.messages[149]?.subject).toBe('Subject 150 refreshed');
    expect(mailStore.messageBody?.text).toBe('body-150');
    expect(emptyViewReadsFromResetBroadcast).toBe(0);
  });

  it('clears the open message when it no longer exists after refresh', async () => {
    const folder = makeFolder(1, { total_emails: 3 });
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 } },
    });
    await flush();

    mailStore.selectMessage(2);
    await flush();

    repo.ensureFolderWindow = async (_accountId, folderId, range: any = {}) => {
      const v = repo._views.get(folderId);
      if (!v) return { total: 0, fetched: 0 };
      v.total = 2;
      if (range.anchor === 'e-2') {
        return {
          total: 2,
          fetched: 0,
          position: 0,
          ids: [],
        };
      }
      v.rows = [makeRow(1), makeRow(3)];
      return {
        total: 2,
        fetched: 2,
        position: range.offset ?? 0,
        ids: ['e-1', 'e-3'],
      };
    };

    await mailStore.refresh();
    await flush();

    expect(mailStore.messages.map((row) => row?.id)).toEqual([1, 3]);
    expect(mailStore.selectedMessageId).toBeNull();
    expect(mailStore.messageBody).toBeNull();
  });
});

describe('refreshLoadedPages after a remote shrink', () => {
  it('publishes the changed total together with the refreshed rows', async () => {
    const view = { rows: [makeRow(1), makeRow(2), makeRow(3)], total: 3 };
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1, { total_emails: 3 })],
      views: { 1: view },
    });
    await flush();
    const originalRows = mailStore.messages;
    const originalSnapshot = mailStore.folderView(1).snapshot;
    expect(Object.isFrozen(originalSnapshot)).toBe(true);
    expect(Object.isFrozen(originalRows)).toBe(true);
    let resolveRows!: (rows: ReturnType<typeof makeRow>[]) => void;
    repo.listMessagesForView = vi.fn(() => new Promise((resolve) => { resolveRows = resolve; }));
    view.rows = [makeRow(3)];
    view.total = 1;
    repo.triggerBroadcast(['messages']);
    await flush();

    expect(repo.listMessagesForView).toHaveBeenCalled();
    expect(mailStore.folderView(1).snapshot).toBe(originalSnapshot);
    expect(mailStore.messages).toBe(originalRows);
    expect(mailStore.totalForFolder).toBe(3);

    resolveRows(view.rows);
    await flush();
    expect(mailStore.messages.map((row) => row?.id)).toEqual([3]);
    expect(mailStore.totalForFolder).toBe(1);
    expect(mailStore.folderView(1).snapshot).not.toBe(originalSnapshot);
    expect(originalSnapshot.total).toBe(3);
    expect(originalRows.map((row) => row?.id)).toEqual([1, 2, 3]);
  });

  it('drops trailing placeholder rows when query_views.total shrinks', async () => {
    // Start with a folder that the cache says has 3 rows and the
    // server agrees on. After the initial paint the user is on the
    // folder; a peer device then destroys two messages. The
    // backend's queryChanges pass updates query_view_items and
    // query_views.total, then fires MESSAGES. The store must read
    // the new authoritative total via queryViewProgress and trim
    // its row buffer so the virtualizer stops rendering the dead
    // tail.
    const folder = makeFolder(1, { total_emails: 3 });
    const view = {
      rows: [makeRow(1), makeRow(2), makeRow(3)],
      total: 3,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(mailStore.messages.map((m) => m.id)).toEqual([1, 2, 3]);
    expect(mailStore.totalForFolder).toBe(3);

    // Peer destroys e-2 and e-3. queryChanges in the worker removed
    // them from query_view_items, leaving the view at 1 row.
    view.rows = [makeRow(1)];
    view.total = 1;
    repo.triggerBroadcast(['messages']);
    await flush();

    expect(mailStore.messages.map((m) => m.id)).toEqual([1]);
    expect(mailStore.messages).toHaveLength(1);
    expect(mailStore.totalForFolder).toBe(1);
  });

  it('coalesces a burst of MESSAGES broadcasts into one cache re-read', async () => {
    // Reproduces what bulk delete (and any rapid-fire broadcast
    // storm, e.g. a queryChanges pass with many removed ids) does to
    // the store. Without coalescing, each broadcast fires its own
    // refreshLoadedPages, and the user sees the row count tick down
    // one step per broadcast.
    const folder = makeFolder(1, { total_emails: 5 });
    const view = {
      rows: [makeRow(1), makeRow(2), makeRow(3), makeRow(4), makeRow(5)],
      total: 5,
    };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    const callsBefore = repo._calls.listMessagesForView;

    // Simulate the outbox's per-id apply loop: each apply broadcasts
    // MESSAGES, each broadcast lands as a separate triggerBroadcast.
    // The cache is only mutated AFTER all of them (server returned
    // batched-success in real life); here we just want to see how
    // many refreshLoadedPages cycles actually run.
    for (let i = 0; i < 10; i += 1) {
      repo.triggerBroadcast(['messages']);
    }
    await flush();

    const callsAfter = repo._calls.listMessagesForView;
    // refreshLoadedPages does one listMessagesForView per painted
    // range. We started with one painted range, so each re-read pass
    // makes exactly one listMessagesForView call. With the
    // single-flight + dirty-flag coalescing, ten broadcasts result
    // in at most two passes (the initial one plus one re-run because
    // the dirty flag was set during it).
    expect(callsAfter - callsBefore).toBeLessThanOrEqual(2);
  });

  it('keeps the new top row visible when a push delivers new mail', async () => {
    // Mailbox/changes raises folder.total_emails first (the
    // currentFolder watcher mirrors that onto state.total); then
    // the queryChanges pass updates the view and broadcasts
    // MESSAGES. After the broadcast the new row at position 0
    // must be the freshly-arrived message and the row count must
    // include it.
    const folder = makeFolder(1, { total_emails: 1 });
    const view = { rows: [makeRow(1)], total: 1 };
    const { mailStore, repo } = await setupStore({
      folders: [folder],
      views: { 1: view },
    });
    await flush();
    expect(mailStore.messages.map((m) => m.id)).toEqual([1]);

    // New mail arrives: total_emails goes 1 -> 2 (Mailbox/changes
    // would update folders; we simulate by reseeding the listFolders
    // response and firing a FOLDERS broadcast), and the query view
    // gets a new row at the head (Email/queryChanges -> apply).
    repo.setFolders([makeFolder(1, { total_emails: 2 })]);
    view.rows = [makeRow(99), makeRow(1)];
    view.total = 2;
    repo.triggerBroadcast(['folders']);
    repo.triggerBroadcast(['messages']);
    await flush();

    expect(mailStore.totalForFolder).toBe(2);
    expect(mailStore.messages.map((m) => m.id)).toEqual([99, 1]);
  });
});

describe('shared accounts and folder subscriptions', () => {
  function makeSharedRepo(repo) {
    repo.listAccounts = async () => [
      { id: 1, is_primary: 1, is_personal: 1, display_name: 'me@example.org', server_origin: 'https://mail.example.com' },
      { id: 2, is_primary: 0, is_personal: 0, display_name: 'other@example.org', server_origin: 'https://mail.example.com' },
    ];
    const primaryFolders = [makeFolder(1, { role: 'inbox', name: 'Inbox' })];
    const subscriptionRights = JSON.stringify({ mayRename: true });
    const sharedFolders = [
      makeFolder(30, {
        account_id: 2,
        name: 'Team',
        is_subscribed: 1,
        rights_json: subscriptionRights,
      }),
      makeFolder(31, {
        account_id: 2,
        name: 'Private',
        is_subscribed: 0,
        rights_json: subscriptionRights,
      }),
    ];
    repo.listFolders = async (accountId) =>
      (Number(accountId) === 2 ? sharedFolders : primaryFolders);
  }

  it('loads shared accounts and their folders alongside the primary account', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    expect(mailStore.accounts.map((a) => a.id)).toEqual([1, 2]);
    expect(mailStore.sharedAccounts.map((a) => a.id)).toEqual([2]);
    expect(mailStore.primaryFolders.map((f) => f.name)).toEqual(['Inbox']);
    expect(mailStore.folders.map((f) => f.name)).toEqual(['Inbox', 'Team', 'Private']);
  });

  it('groups only subscribed shared folders into sharedFolderGroups', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    expect(mailStore.sharedFolderGroups).toHaveLength(1);
    const group = mailStore.sharedFolderGroups[0];
    expect(group.account.id).toBe(2);
    expect(group.folders.map((f) => f.name)).toEqual(['Team']);
  });

  it('setFolderSubscription enqueues the mutation and runs it immediately', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    let inserted;
    repo.insertPendingMutation = async (input) => {
      inserted = input;
      return { id: 7 };
    };
    let ranMutationId;
    repo.runMutation = async (_accountId, mutationId) => {
      ranMutationId = mutationId;
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    const ok = await mailStore.setFolderSubscription(31, true);
    expect(ok).toBe(true);
    expect(inserted.mutationType).toBe('setMailboxSubscription');
    expect(JSON.parse(inserted.requestJson)).toEqual({
      operations: [{ folderId: 31, isSubscribed: true }],
    });
    expect(ranMutationId).toBe(7);
    expect(mailStore.subscriptionPendingFolderIds.has(31)).toBe(false);
  });

  it('setFolderSubscription reports failure and surfaces the store error', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    repo.runMutation = async () => ({ attempted: 1, succeeded: 0, failed: 1 });
    repo.getPendingMutationError = async () => ({
      type: 'notUpdated',
      detail: { type: 'forbidden', description: 'You are not allowed to modify this mailbox.' },
    });

    const ok = await mailStore.setFolderSubscription(31, true);
    expect(ok).toBe(false);
    expect(mailStore.error).toBeTruthy();
    expect(mailStore.subscriptionPendingFolderIds.has(31)).toBe(false);
  });

  it('batches subscriptions once and restores subscription plus star only for failed ids', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    mailStore.folders = mailStore.folders.map((folder) => (
      folder.id === 30 || folder.id === 31
        ? { ...folder, is_subscribed: 1, is_starred: 1 }
        : folder
    ));
    const inserts = [];
    repo.insertPendingMutation = async (input) => {
      inserts.push(input);
      return { id: 77 };
    };
    repo.runMutation = async () => ({
      attempted: 1,
      succeeded: 0,
      failed: 1,
      result: {
        succeededIds: [30],
        errors: { 31: { type: 'notUpdated', detail: { type: 'forbidden' } } },
      },
    });
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({ type: 'notUpdated', detail: { type: 'forbidden' } }),
    });

    expect(await mailStore.setFolderSubscriptions([30, 31], false)).toBe(false);
    expect(inserts).toHaveLength(1);
    expect(JSON.parse(inserts[0].requestJson)).toEqual({
      operations: [
        { folderId: 30, isSubscribed: false },
        { folderId: 31, isSubscribed: false },
      ],
    });
    expect(mailStore.folders.find((folder) => folder.id === 30))
      .toMatchObject({ is_subscribed: 0, is_starred: 0 });
    expect(mailStore.folders.find((folder) => folder.id === 31))
      .toMatchObject({ is_subscribed: 1, is_starred: 1 });
  });

  it('setFolderStarred applies optimistically and persists via the repo', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    const calls: any[] = [];
    repo.setFoldersStarred = async (folderIds, isStarred) => {
      calls.push({ folderIds, isStarred });
      return { applied: 1 };
    };

    const ok = await mailStore.setFolderStarred(30, true);
    expect(ok).toBe(true);
    expect(calls).toEqual([{ folderIds: [30], isStarred: true }]);
    expect(mailStore.folders.find((f) => f.id === 30)?.is_starred).toBe(1);
  });

  it('setFolderStarred rolls back the optimistic flag when the write fails', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    repo.setFoldersStarred = async () => {
      throw new Error('disk full');
    };

    const ok = await mailStore.setFolderStarred(30, true);
    expect(ok).toBe(false);
    expect(mailStore.folders.find((f) => f.id === 30)?.is_starred ?? 0).toBeFalsy();
    expect(mailStore.error).toContain('disk full');
  });

  it('sets several stars with one Repository call and skips unsubscribed folders', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    const calls = [];
    repo.setFoldersStarred = async (folderIds, isStarred) => {
      calls.push({ folderIds, isStarred });
      return { applied: folderIds.length };
    };

    expect(await mailStore.setFoldersStarred([30, 31], true)).toBe(true);
    expect(calls).toEqual([{ folderIds: [30], isStarred: true }]);
    expect(mailStore.folders.find((folder) => folder.id === 30)?.is_starred).toBe(1);
    expect(mailStore.folders.find((folder) => folder.id === 31)?.is_starred ?? 0).toBe(0);
  });

  it('blocks cross-account drops and shared destructive actions without item rights', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    let inserts = 0;
    repo.insertPendingMutation = async () => {
      inserts += 1;
      return { id: inserts };
    };

    mailStore.currentFolderId = 1;
    expect(mailStore.canMoveToFolder(30)).toBe(false);
    await expect(mailStore.moveMessages([7], 30))
      .rejects.toThrow('Cannot copy messages into that folder');

    mailStore.currentFolderId = 30;
    expect(mailStore.canMoveToFolder(1)).toBe(false);
    await mailStore.destroyMessages([7]);
    expect(mailStore.error).toContain('permission to remove messages');
    expect(await mailStore.archiveMessages([7]))
      .toEqual({ succeeded: 0, failed: 0, skipped: 0 });
    const junk = await mailStore.junkMessages([7]);
    expect(junk).toEqual({ succeeded: 0, failed: 0, skipped: 0 });
    expect(inserts).toBe(0);
  });

  it('reports a missing current folder separately from shared-account guards', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    mailStore.currentFolderId = 999_999;

    expect(await mailStore.archiveMessages([7]))
      .toEqual({ succeeded: 0, failed: 1, skipped: 0 });
    expect(mailStore.error).toContain('current folder is no longer available');
    expect(mailStore.error).not.toContain('shared-account');
    await mailStore.destroyMessages([7]);
    expect(mailStore.error).toContain('current folder is no longer available');
    expect(mailStore.error).not.toContain('shared-account');
  });

  it('rejects a second toggle while one is already in flight for the folder', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();

    let release;
    repo.runMutation = () => new Promise((resolve) => {
      release = () => resolve({ attempted: 1, succeeded: 1, failed: 0 });
    });

    const first = mailStore.setFolderSubscription(31, true);
    await flush(1);
    expect(mailStore.subscriptionPendingFolderIds.has(31)).toBe(true);
    // The dialog disables the checkbox while pending; the store also
    // refuses a concurrent toggle so two rapid clicks cannot race.
    const second = await mailStore.setFolderSubscription(31, false);
    expect(second).toBe(false);

    release();
    expect(await first).toBe(true);
    expect(mailStore.subscriptionPendingFolderIds.has(31)).toBe(false);
  });

  it('returns false when a mixed subscription request omits an already-pending id', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    mailStore.subscriptionPendingFolderIds = new Set([31]);
    let requested;
    repo.insertPendingMutation = async (input) => {
      requested = JSON.parse(input.requestJson);
      return { id: 88 };
    };
    repo.runMutation = async () => ({
      attempted: 1,
      succeeded: 1,
      failed: 0,
      result: { succeededIds: [30], errors: {} },
    });

    expect(await mailStore.setFolderSubscriptions([30, 31], false)).toBe(false);
    expect(requested).toEqual({
      operations: [{ folderId: 30, isSubscribed: false }],
    });
    expect(mailStore.error).toContain('already have a subscription change in progress');
  });

  it('uses shared-account role targets while queueing under the primary runner', async () => {
    const { mailStore, repo } = await setupStore();
    makeSharedRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    const itemRights = JSON.stringify({
      mayReadItems: true,
      mayAddItems: true,
      mayRemoveItems: true,
    });
    mailStore.folders = mailStore.folders.map((folder) =>
      folder.id === 30 ? { ...folder, rights_json: itemRights } : folder);
    mailStore.folders.push(makeFolder(32, {
      account_id: 2,
      name: 'Shared Archive',
      role: 'archive',
      rights_json: itemRights,
    }) as any);
    mailStore.currentFolderId = 30;
    let inserted;
    repo.insertPendingMutation = async (input) => {
      inserted = input;
      return { id: 101 };
    };
    repo.runMutation = async () => ({ attempted: 1, succeeded: 1, failed: 0 });

    expect(await mailStore.archiveMessages([7]))
      .toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(inserted.accountId).toBe(1);
    expect(inserted.mutationType).toBe(MUTATION_TYPE.MOVE_TO_FOLDERS);
    expect(JSON.parse(inserted.requestJson)).toEqual({
      messageIds: [7],
      addFolderIds: [32],
      removeFolderIds: [30],
    });
    expect(mailStore.notice).toBe('Archived');
  });
});

describe('folder create/rename/delete actions', () => {
  // Inbox (role) + Projects > Alpha chain + leaf Reports, all on the
  // signed-in account.
  function makeCrudRepo(repo) {
    repo.setFolders([
      makeFolder(1, { role: 'inbox', name: 'Inbox' }),
      makeFolder(10, { name: 'Projects', parent_id: null }),
      makeFolder(11, { name: 'Alpha', parent_id: 10 }),
      makeFolder(20, { name: 'Reports', parent_id: null }),
    ]);
  }

  async function setupCrudStore() {
    const { mailStore, repo } = await setupStore();
    makeCrudRepo(repo);
    await mailStore.refreshFolders();
    await flush();
    return { mailStore, repo };
  }

  it('createFolder queues a createMailbox mutation and runs it immediately', async () => {
    const { mailStore, repo } = await setupCrudStore();
    let inserted;
    repo.insertPendingMutation = async (input) => {
      inserted = input;
      return { id: 5 };
    };
    let ranMutationId;
    repo.runMutation = async (_accountId, mutationId) => {
      ranMutationId = mutationId;
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    const result = await mailStore.createFolder({ name: '  Receipts  ', parentFolderId: 10 });
    expect(result).toEqual({ ok: true });
    expect(inserted.mutationType).toBe('createMailbox');
    expect(JSON.parse(inserted.requestJson)).toEqual({
      operations: [{ clientId: 'c1', name: 'Receipts', parentFolderId: 10 }],
    });
    expect(ranMutationId).toBe(5);
    expect(mailStore.folderCreatePending).toBe(false);
  });

  it('createFolder rejects a duplicate sibling name without queueing', async () => {
    const { mailStore, repo } = await setupCrudStore();
    let inserts = 0;
    repo.insertPendingMutation = async () => {
      inserts += 1;
      return { id: 1 };
    };

    // Case-insensitive: "alpha" collides with the existing "Alpha"
    // under the same parent.
    const result = await mailStore.createFolder({ name: 'alpha', parentFolderId: 10 });
    expect(result).toEqual({ ok: false, reason: 'duplicateName' });
    expect(inserts).toBe(0);
    expect(mailStore.error).toContain('already exists');
  });

  it('updateFolder refuses system folders and parent loops client-side', async () => {
    const { mailStore, repo } = await setupCrudStore();
    let inserts = 0;
    repo.insertPendingMutation = async () => {
      inserts += 1;
      return { id: 1 };
    };

    expect(await mailStore.updateFolder(1, { name: 'Mailbox' }))
      .toEqual({ ok: false, reason: 'systemFolder' });
    // Moving Projects under its own child Alpha would orphan the chain.
    expect(await mailStore.updateFolder(10, { parentFolderId: 11 }))
      .toEqual({ ok: false, reason: 'parentLoop' });
    expect(inserts).toBe(0);
  });

  it('updateFolder queues only the fields that actually changed', async () => {
    const { mailStore, repo } = await setupCrudStore();
    let inserted;
    repo.insertPendingMutation = async (input) => {
      inserted = input;
      return { id: 6 };
    };
    repo.runMutation = async () => ({ attempted: 1, succeeded: 1, failed: 0 });

    // Same name, new parent: the request must carry the move but not a
    // no-op rename.
    const result = await mailStore.updateFolder(20, { name: 'Reports', parentFolderId: 10 });
    expect(result).toEqual({ ok: true });
    expect(inserted.mutationType).toBe('updateMailbox');
    expect(JSON.parse(inserted.requestJson)).toEqual({
      operations: [{ folderId: 20, parentFolderId: 10 }],
    });
  });

  it('deleteFolder blocks folders that still have children', async () => {
    const { mailStore, repo } = await setupCrudStore();
    let inserts = 0;
    repo.insertPendingMutation = async () => {
      inserts += 1;
      return { id: 1 };
    };

    const result = await mailStore.deleteFolder(10);
    expect(result).toEqual({ ok: false, reason: 'mailboxHasChild' });
    expect(inserts).toBe(0);
  });

  it('deleteFolder surfaces mailboxHasEmail so the dialog can escalate', async () => {
    const { mailStore, repo } = await setupCrudStore();
    let requested;
    repo.insertPendingMutation = async (input) => {
      requested = JSON.parse(input.requestJson);
      return { id: 9 };
    };
    repo.runMutation = async () => ({ attempted: 1, succeeded: 0, failed: 1 });
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({ type: 'notDestroyed', detail: { type: 'mailboxHasEmail' } }),
    });

    const result = await mailStore.deleteFolder(20);
    expect(result).toEqual({ ok: false, reason: 'mailboxHasEmail' });
    expect(requested).toEqual({
      operations: [{ folderId: 20, onDestroyRemoveEmails: false }],
    });
    // The escalation is expected flow, not an error toast.
    expect(mailStore.error).toBeNull();
    expect(mailStore.folderEditPendingIds.has(20)).toBe(false);
  });

  it('deleteFolder retries with onDestroyRemoveEmails and reselects the inbox', async () => {
    const { mailStore, repo } = await setupCrudStore();
    mailStore.currentFolderId = 20;
    let requested;
    repo.insertPendingMutation = async (input) => {
      requested = JSON.parse(input.requestJson);
      return { id: 10 };
    };
    let runs = 0;
    repo.runMutation = async () => {
      runs += 1;
      return runs === 1
        ? { attempted: 1, succeeded: 0, failed: 1 }
        : { attempted: 1, succeeded: 1, failed: 0 };
    };
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({
        type: 'notDestroyed',
        detail: { type: 'mailboxHasEmail' },
      }),
    });

    expect(await mailStore.deleteFolder(20))
      .toEqual({ ok: false, reason: 'mailboxHasEmail' });
    const result = await mailStore.deleteFolder(20, { removeEmails: true });
    expect(result).toEqual({ ok: true });
    expect(requested).toEqual({
      operations: [{ folderId: 20, onDestroyRemoveEmails: true }],
    });
    expect(mailStore.currentFolderId).toBe(1);
  });

  it('deletes one depth layer per plural mutation and prunes ancestors after child failure', async () => {
    const { mailStore, repo } = await setupCrudStore();
    const requests = [];
    repo.insertPendingMutation = async (input) => {
      requests.push(JSON.parse(input.requestJson));
      return { id: requests.length };
    };
    repo.runMutation = async () => {
      if (requests.length === 1) {
        return {
          attempted: 1,
          succeeded: 0,
          failed: 1,
          result: {
            succeededIds: [],
            errors: {
              11: { type: 'notDestroyed', detail: { type: 'mailboxHasEmail' } },
            },
          },
        };
      }
      return {
        attempted: 1,
        succeeded: 1,
        failed: 0,
        result: {
          succeededIds: [20],
          errors: {},
        },
      };
    };
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({
        type: 'notDestroyed',
        detail: { type: 'mailboxHasEmail' },
      }),
    });

    const result = await mailStore.deleteFolders([10, 11, 20], {
      skipChildCheck: true,
    });
    expect(requests).toEqual([
      {
        operations: [{ folderId: 11, onDestroyRemoveEmails: false }],
      },
      {
        operations: [{ folderId: 20, onDestroyRemoveEmails: false }],
      },
    ]);
    expect(result.succeededIds).toEqual([20]);
    expect(result.errors?.['11']?.detail?.type).toBe('mailboxHasEmail');
    expect(result.errors?.['10']?.type).toBe('childFailed');
  });

  it('uses destructive retry only after each depth reports mailboxHasEmail', async () => {
    const { mailStore, repo } = await setupCrudStore();
    const requests = [];
    repo.insertPendingMutation = async (input) => {
      requests.push(JSON.parse(input.requestJson));
      return { id: requests.length };
    };
    repo.runMutation = async () => {
      const operation = requests.at(-1).operations[0];
      if (operation.onDestroyRemoveEmails) {
        return {
          attempted: 1,
          succeeded: 1,
          failed: 0,
          result: { succeededIds: [operation.folderId], errors: {} },
        };
      }
      return {
        attempted: 1,
        succeeded: 0,
        failed: 1,
        result: {
          succeededIds: [],
          errors: {
            [operation.folderId]: {
              type: 'notDestroyed',
              detail: { type: 'mailboxHasEmail' },
            },
          },
        },
      };
    };
    repo.getPendingMutationError = async () => ({
      error_json: JSON.stringify({
        type: 'notDestroyed',
        detail: { type: 'mailboxHasEmail' },
      }),
    });

    expect((await mailStore.deleteFolders([10, 11], { skipChildCheck: true })).ok).toBe(false);
    expect((await mailStore.deleteFolders([10, 11], {
      removeEmails: true,
      skipChildCheck: true,
    })).ok).toBe(true);
    expect(requests.map((request) => request.operations[0])).toEqual([
      { folderId: 11, onDestroyRemoveEmails: false },
      { folderId: 11, onDestroyRemoveEmails: true },
      { folderId: 10, onDestroyRemoveEmails: false },
      { folderId: 10, onDestroyRemoveEmails: true },
    ]);
  });

  it('carries a partial folder result through the real OutboxRunner into delete semantics', async () => {
    const engine = await bootTestEngine();
    const handlers = makeHandlers(engine);
    const account = (await handlers[DB_RPC.ACCOUNT_UPSERT]({
      displayName: 'Runner',
      primaryEmail: 'runner@example.org',
      serverOrigin: 'https://mail.example.org',
      remoteAccountId: 'acct-runner',
      isPrimary: true,
    })).row;
    const perId = {
      succeededIds: [20],
      errors: {
        11: { type: 'notDestroyed', detail: { type: 'mailboxHasEmail' } },
        21: { type: 'notDestroyed', detail: { type: 'forbidden' } },
      },
    };
    // Keep one actual success in the result while also returning a
    // differently ordered mixed error map. The store must preserve the
    // ids/errors and choose the actionable non-escalation reason.
    const runner = new OutboxRunner({
      accountId: account.id,
      handlers,
      processRow: async () => ({
        ok: false,
        error: { type: 'notDestroyed', terminal: true, result: perId },
        result: perId,
      }),
      options: { notifyDelayMs: 0 },
    });
    try {
      const { mailStore, repo } = await setupCrudStore();
      const template = mailStore.folders.find((folder) => folder.id === 20)!;
      mailStore.folders = [
        ...mailStore.folders,
        {
          ...template,
          id: 21,
          remote_id: 'mb-21',
          name: 'Other',
        },
      ];
      repo.insertPendingMutation = (input) =>
        handlers[DB_RPC.PENDING_MUTATION_INSERT](input);
      repo.runMutation = (_accountId, mutationId) => runner.runMutation(mutationId);
      repo.getPendingMutationError = (mutationId) =>
        handlers[DB_RPC.PENDING_MUTATION_GET_ERROR]({ mutationId });

      const result = await mailStore.deleteFolders([11, 20, 21], {
        skipChildCheck: true,
      });
      expect(result.ok).toBe(false);
      expect(result.succeededIds).toEqual([20]);
      expect(result.errors?.['11']?.detail?.type).toBe('mailboxHasEmail');
      expect(result.errors?.['21']?.detail?.type).toBe('forbidden');
      expect(result.reason).toBe('forbidden');
      expect(mailStore.error).toBe('Could not delete folder (forbidden).');
    } finally {
      await runner.stop();
      await engine.close();
    }
  });
});

describe('per-folder views for message list columns', () => {
  it('binds a folder view, primes its first page and pins the displayed folders for push refresh', async () => {
    const pinned: number[][] = [];
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 2 })],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(21), makeRow(22)], total: 2 },
      },
    });
    repo.setActiveFolderViews = async (_accountId, folderIds) => {
      pinned.push([...folderIds].sort((a, b) => a - b));
    };
    await flush();
    expect(mailStore.currentFolderId).toBe(1);
    // A folder no column shows has no view yet.
    expect(mailStore.folderView(2).messages).toEqual([]);

    const release = mailStore.bindFolderView(2);
    await flush();

    expect(mailStore.folderView(2).messages.map((row) => row?.id)).toEqual([21, 22]);
    expect(mailStore.folderView(2).total).toBe(2);
    expect(mailStore.folderView(2).isLoading).toBe(false);
    // The primary column's aliases still describe the primary folder.
    expect(mailStore.messages.map((row) => row?.id)).toEqual([1]);
    expect(pinned.at(-1)).toEqual([1, 2]);

    release();
    expect(pinned.at(-1)).toEqual([1]);
    // The cache outlives the binding so re-binding paints without a fetch.
    const fetches = repo._calls.ensureFolderWindow;
    mailStore.bindFolderView(2);
    await flush();
    expect(repo._calls.ensureFolderWindow).toBe(fetches);
  });

  it('re-reads every bound folder on a MESSAGES broadcast, not just the primary one', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 1 })],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(21)], total: 1 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();
    expect(mailStore.folderView(2).messages.map((row) => row?.id)).toEqual([21]);

    // A peer delivered mail to folder 2 (a change the sync layer wrote to SQLite).
    repo.setView(2, { rows: [makeRow(23), makeRow(21)], total: 2 });
    repo.triggerBroadcast([TABLE_FAMILIES.MESSAGES]);
    await flush(10);

    expect(mailStore.folderView(2).messages.map((row) => row?.id)).toEqual([23, 21]);
    expect(mailStore.folderView(2).total).toBe(2);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([1]);
  });

  it('records the folder a message was opened from and resolves the open row from it', async () => {
    const { mailStore } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 1 })],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(21, { subject: 'From column two' })], total: 1 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();

    mailStore.selectMessage(21, 2);
    expect(mailStore.selectedMessageId).toBe(21);
    expect(mailStore.selectedMessageFolderId).toBe(2);
    expect(mailStore.focusedFolderId).toBe(2);
    expect(mailStore.openMessage?.subject).toBe('From column two');
    expect(mailStore.openMessageFolder?.id).toBe(2);
    // The folder list's selection is untouched.
    expect(mailStore.currentFolderId).toBe(1);

    // Picking another primary folder leaves the other column's open message alone...
    mailStore.selectFolder(1);
    expect(mailStore.selectedMessageId).toBe(21);
    // ...but a selection or open message in the picked folder is dropped.
    mailStore.selectMessage(1, 1);
    mailStore.selectFolder(1);
    expect(mailStore.selectedMessageId).toBeNull();
  });

  it('keeps one selection across columns, attributed to its folder', async () => {
    const { mailStore } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 2 })],
      views: {
        1: { rows: [makeRow(1), makeRow(2)], total: 2 },
        2: { rows: [makeRow(21), makeRow(22)], total: 2 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();

    mailStore.setSelection(2, new Set([21]));
    expect(mailStore.selectionFolderId).toBe(2);
    // A direct write keeps the attribution while rows remain.
    mailStore.selectedIds = new Set([21, 22]);
    expect(mailStore.selectionFolderId).toBe(2);
    // Claiming for another folder replaces the set; clearing drops the owner.
    mailStore.setSelection(1, new Set([1]));
    expect([...mailStore.selectedIds]).toEqual([1]);
    expect(mailStore.selectionFolderId).toBe(1);
    mailStore.clearSelection();
    expect(mailStore.selectionFolderId).toBeNull();

    // selectAll for a column fills the selection from that folder's canonical view.
    await mailStore.selectAllLoadedMessages({ folderId: 2 });
    expect([...mailStore.selectedIds].sort((a, b) => a - b)).toEqual([21, 22]);
    expect(mailStore.selectionFolderId).toBe(2);
  });

  it('repaints both columns of a cross-column move from the local cache', async () => {
    const inbox = makeFolder(1, { total_emails: 2, may_remove_items: 1, may_add_items: 1 });
    const archive = makeFolder(2, {
      role: 'archive', total_emails: 1, may_remove_items: 1, may_add_items: 1,
    });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: {
        1: { rows: [makeRow(7), makeRow(8)], total: 2 },
        2: { rows: [makeRow(21)], total: 1 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();
    const fetchesBefore = repo._calls.ensureFolderWindow;
    repo.insertPendingMutation = async () => ({ id: 91 });
    repo.runMutation = async () => {
      // The outbox placed the moved row in the destination view.
      repo.setView(1, { rows: [makeRow(8)], total: 1 });
      repo.setView(2, { rows: [makeRow(7), makeRow(21)], total: 2 });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    const result = await mailStore.moveMessages([7], 2, { sourceFolderId: 1 });
    await flush();

    expect(result).toEqual({ succeeded: 1, failed: 0, skipped: 0 });
    expect(mailStore.messages.map((row) => row?.id)).toEqual([8]);
    expect(mailStore.totalForFolder).toBe(1);
    expect(mailStore.folderView(2).messages.map((row) => row?.id)).toEqual([7, 21]);
    expect(mailStore.folderView(2).total).toBe(2);
    // Both repaints came from SQLite; the move was the only server call.
    expect(repo._calls.ensureFolderWindow).toBe(fetchesBefore);
  });

  it('refetches a destination column whose view the outbox could not place into', async () => {
    const inbox = makeFolder(1, { total_emails: 1, may_remove_items: 1, may_add_items: 1 });
    const archive = makeFolder(2, {
      role: 'archive', total_emails: 1, may_remove_items: 1, may_add_items: 1,
    });
    const { mailStore, repo } = await setupStore({
      folders: [inbox, archive],
      views: {
        1: { rows: [makeRow(7)], total: 1 },
        2: { rows: [makeRow(21)], total: 1 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();
    const fetchesBefore = repo._calls.ensureFolderWindow;
    repo.insertPendingMutation = async () => ({ id: 92 });
    repo.runMutation = async () => {
      repo.setView(1, { rows: [], total: 0 });
      repo.setView(2, { rows: [makeRow(7), makeRow(21)], total: 2, stale: true });
      return { attempted: 1, succeeded: 1, failed: 0 };
    };

    await mailStore.moveMessages([7], 2, { sourceFolderId: 1 });
    await flush(10);

    expect(mailStore.folderView(2).messages.map((row) => row?.id)).toEqual([7, 21]);
    expect(repo._calls.ensureFolderWindow).toBe(fetchesBefore + 1);
  });

  it('refreshes one column\'s folder without touching the others', async () => {
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 1 })],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(21)], total: 1 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();
    const resetFolders: number[] = [];
    repo.setView(2, { rows: [makeRow(22), makeRow(21)], total: 2 });
    repo.resetViewForFolder = async (_accountId, folderId) => {
      resetFolders.push(Number(folderId));
      return { deleted: 1 };
    };

    await mailStore.refresh(2);
    await flush();

    expect(resetFolders).toEqual([2]);
    expect(mailStore.folderView(2).messages.map((row) => row?.id)).toEqual([22, 21]);
    expect(mailStore.folderView(2).isLoading).toBe(false);
    expect(mailStore.messages.map((row) => row?.id)).toEqual([1]);
  });

  it('runs one manual refresh per folder at a time', async () => {
    // Two columns showing the same folder each have a Refresh control.
    const { mailStore, repo } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 1 })],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(21)], total: 1 },
      },
    });
    mailStore.bindFolderView(2);
    await flush();
    let resets = 0;
    repo.resetViewForFolder = async () => {
      resets += 1;
      await new Promise((resolve) => { setTimeout(resolve, 5); });
      return { deleted: 1 };
    };

    const first = mailStore.refresh(2);
    const second = mailStore.refresh(2);
    await Promise.all([first, second]);
    await flush();
    expect(resets).toBe(1);

    // Once settled the next click refreshes again.
    await mailStore.refresh(2);
    expect(resets).toBe(2);
  });

  it('drops a folder\'s open message, cursor and checked rows once no column shows it', async () => {
    const { mailStore } = await setupStore({
      folders: [makeFolder(1), makeFolder(2, { total_emails: 2 })],
      views: {
        1: { rows: [makeRow(1)], total: 1 },
        2: { rows: [makeRow(21), makeRow(22)], total: 2 },
      },
    });
    const release = mailStore.bindFolderView(2);
    await flush();
    mailStore.selectMessage(21, 2);
    mailStore.setSelection(2, new Set([22]));

    // Still shown: nothing changes.
    mailStore.releaseFolderInteractions(2);
    expect(mailStore.selectedMessageId).toBe(21);
    expect([...mailStore.selectedIds]).toEqual([22]);

    release();
    mailStore.releaseFolderInteractions(2);
    expect(mailStore.selectedMessageId).toBeNull();
    expect(mailStore.focusedMessageId).toBeNull();
    expect(mailStore.selectedIds.size).toBe(0);

    // The primary folder is always shown.
    mailStore.selectMessage(1, 1);
    mailStore.releaseFolderInteractions(1);
    expect(mailStore.selectedMessageId).toBe(1);
  });
});
