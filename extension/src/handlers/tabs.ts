/**
 * @module handlers/tabs
 *
 * Tab lifecycle management: create, select, close, and list browser tabs.
 * Tracks per-tab metadata (stealth mode, tech stack) and enforces session
 * isolation via Chrome tab groups in multi-client mode.
 *
 * Key exports:
 * - {@link TabHandlers} — main class registered by background.ts
 *
 * Adapted from Blueprint MCP (Apache 2.0)
 */

import { Logger } from '../utils/logger.js';
import { IconManager } from '../utils/icons.js';
import type { SessionContext } from '../session-context.js';

/** Serializable tab descriptor returned to the MCP server. */
interface TabInfo {
  id: number;
  index: number;
  title: string;
  url: string;
  /** False for chrome:// and chrome-extension:// URLs that cannot be automated. */
  automatable: boolean;
  attached?: boolean;
  groupId?: number;
  stealthMode?: boolean | null;
  /** Window type — 'normal', 'popup', 'panel', 'devtools'. */
  windowType?: string;
  /** Framework/library detection results from the content script. */
  techStack?: any;
}

const NO_TAB_ATTACHED =
  'No tab is attached to this session. Attach one first — call browser_tabs with action="new", or action="select" to take an existing tab.';

/**
 * Manages browser tab CRUD, attaching/detaching, stealth mode tracking,
 * tech stack metadata, and per-session tab group isolation.
 *
 * Injectors for console capture and dialog overrides are set post-construction
 * to avoid circular dependency with those handler classes.
 */
export class TabHandlers {
  private browser: typeof chrome;
  private logger: Logger;
  private iconManager: IconManager;
  private ctx: SessionContext;
  private techStackInfo: Map<number, any> = new Map();

  // Session → tab group isolation
  private sessionGroups: Map<string, number> = new Map();   // sessionId → Chrome groupId
  private groupSessions: Map<number, string> = new Map();   // groupId → sessionId (reverse)
  private colorIndex: number = 0;

  private static readonly COLOR_STORE_KEY = 'supersurf.sessionGroupColors';

  /** Active colors only — never assign grey as the live session color. */
  private static readonly ACTIVE_GROUP_COLORS: chrome.tabGroups.Color[] = [
    'blue', 'red', 'green', 'yellow', 'purple', 'cyan', 'pink', 'orange',
  ];

  private consoleInjector: ((tabId: number) => Promise<void>) | null = null;
  private dialogInjector: ((tabId: number) => Promise<void>) | null = null;

  /**
   * Transient per-command recovery note. Set by ensureAttachedTab() when
   * recovery fires, consumed by the websocket layer after the command
   * handler returns so the note can be attached to the response envelope.
   * Single-slot buffer — handlers run serially per session.
   */
  private _lastRecoveryNote: {
    reason: 'no-attached-tab' | 'stale-attached-tab';
    previousTabId: number | null;
    newTabId: number;
    url: string;
  } | null = null;

  constructor(browserAPI: typeof chrome, logger: Logger, iconManager: IconManager, sessionContext: SessionContext) {
    this.browser = browserAPI;
    this.logger = logger;
    this.iconManager = iconManager;
    this.ctx = sessionContext;

    // Listen for tab close
    this.browser.tabs.onRemoved.addListener((tabId) => this.handleTabClosed(tabId));

    // Clean up session→group maps if a group is removed externally
    this.browser.tabGroups.onRemoved.addListener((group) => this.handleGroupRemoved(group.id));
  }

  /** Register a callback that injects console capture into newly attached tabs. */
  setConsoleInjector(fn: (tabId: number) => Promise<void>): void {
    this.consoleInjector = fn;
  }

  /** Register a callback that injects dialog overrides into newly attached tabs. */
  setDialogInjector(fn: (tabId: number) => Promise<void>): void {
    this.dialogInjector = fn;
  }

  /** Returns the currently attached tab ID for this session, or null if no tab is attached. */
  getAttachedTabId(sessionId: string | null): number | null {
    return this.ctx.getSession(sessionId).attachedTabId;
  }

  /**
   * The calling session's attached tab id, or throw if it has none.
   *
   * For the per-tab data readers (network log, console messages): their
   * underlying stores treat "no tab" as *every* tab, so handing them a plain
   * `getAttachedTabId()` null lets a session with no tab read — or clear —
   * another session's capture. Throws rather than auto-resolving a tab:
   * picking a tab on the agent's behalf is smart-mode, and rather than
   * returning an empty list, because "you have no traffic" is a different and
   * false statement from "you have no tab".
   */
  requireAttachedTabId(sessionId: string | null): number {
    const tabId = this.ctx.getSession(sessionId).attachedTabId;
    if (tabId === null) {
      throw new Error(NO_TAB_ATTACHED);
    }
    return tabId;
  }

  /** True if any live session currently has this tab attached. For broadcast-style
   *  listeners (tab URL updates, navigation guard) that have no calling session
   *  to scope to — a tab event names a tab, not a session. */
  isTabAttachedByAnySession(tabId: number): boolean {
    for (const [, s] of this.ctx.sessionEntries()) {
      if (s.attachedTabId === tabId) return true;
    }
    return false;
  }

  /** True if any live session has a tab attached. Used by the popup UI, which
   *  is one global surface with no calling session of its own. */
  hasAnyAttachedTab(): boolean {
    return this.ctx.sessionEntries().some(([, s]) => s.attachedTabId !== null);
  }

  /**
   * Resolve the current attached tab, recovering if it is null or stale.
   *
   * Recovery order:
   *   1. If `attachedTabId` is set AND `chrome.tabs.get` succeeds, return as-is.
   *   2. Otherwise (null or stale), pick the most recently active visible
   *      automatable tab — preferring tabs in the current focused window.
   *   3. If no candidates exist, throw with a clear error.
   *
   * On recovery, updates sessionContext + icon manager and logs the event
   * so audit analysis can see it happened.
   *
   * @returns `{ tabId, recovery? }` — `recovery` is undefined when no recovery was needed.
   */
  async ensureAttachedTab(sessionId: string | null, explicitTabId?: number): Promise<{
    tabId: number;
    recovery?: {
      reason: 'no-attached-tab' | 'stale-attached-tab';
      previousTabId: number | null;
      newTabId: number;
      url: string;
    };
  }> {
    // Explicit override (concurrency isolation): a caller that pins a tabId
    // acts on exactly that tab. Verify it's alive and return it WITHOUT
    // mutating the shared `attachedTabId` global — otherwise one caller's
    // explicit target would flip a concurrent caller's view of "the" tab,
    // which is the exact race this override exists to prevent.
    if (explicitTabId != null) {
      await this.browser.tabs.get(explicitTabId); // throws → clear error if the tab is gone
      return { tabId: explicitTabId };
    }

    const s = this.ctx.getSession(sessionId);
    const previousTabId = s.attachedTabId;

    // Path 1: attached tab exists — verify it is still alive
    if (previousTabId !== null) {
      try {
        await this.browser.tabs.get(previousTabId);
        return { tabId: previousTabId };
      } catch {
        // Stale — fall through to recovery
        s.attachedTabId = null;
        this.ctx.persistSession();
        this.iconManager.setAttachedTab(null);
      }
    }

    const reason: 'no-attached-tab' | 'stale-attached-tab' =
      previousTabId === null ? 'no-attached-tab' : 'stale-attached-tab';

    // Determine the preferred window (current focused window if available)
    let preferredWindowId: number | undefined;
    try {
      const win = await (this.browser as any).windows.getCurrent();
      preferredWindowId = win?.id;
    } catch {
      // windows API not available (e.g. in tests) — skip preference
    }

    // Owned tabs only: never recover onto another session's or the human's tab.
    const target = await this.pickOwnedTab(sessionId, preferredWindowId);
    if (!target) throw new Error(NO_TAB_ATTACHED);

    s.attachedTabId = target.id!;
    this.ctx.persistSession();
    this.iconManager.setAttachedTab(target.id!);

    this.logger.log(
      `[TabHandlers] Tab recovery (${reason}): previous=${previousTabId} → new=${target.id} (${target.url})`
    );

    const recovery = {
      reason,
      previousTabId,
      newTabId: target.id!,
      url: target.url || '',
    };
    this._lastRecoveryNote = recovery;

    return { tabId: target.id!, recovery };
  }

  /**
   * Consume and clear the last recovery note. Called by the websocket layer
   * after a command handler returns so it can attach the note to the
   * response envelope. Returns null if no recovery happened this call.
   */
  consumeRecoveryNote(): {
    reason: 'no-attached-tab' | 'stale-attached-tab';
    previousTabId: number | null;
    newTabId: number;
    url: string;
  } | null {
    const note = this._lastRecoveryNote;
    this._lastRecoveryNote = null;
    return note;
  }

  /** Reset the recovery-note buffer before a command runs. */
  clearRecoveryNote(): void {
    this._lastRecoveryNote = null;
  }

  /** Store framework/library detection results reported by the content script. */
  setTechStackInfo(tabId: number, techStack: any): void {
    this.techStackInfo.set(tabId, techStack);
  }

  // ─── Tab Group Management ──────────────────────────────────────

  /**
   * Assign a tab to a session's group. Creates the group lazily on first tab.
   */
  private async assignTabToGroup(tabId: number, sessionId: string): Promise<number> {
    const existing = await this.findGroupByClientId(sessionId);

    if (existing) {
      const stored = await this.loadStoredColor(sessionId);
      const restore = stored ?? (existing.color !== 'grey' ? existing.color : null);
      if (restore && existing.color !== restore) {
        await this.browser.tabGroups.update(existing.id, { color: restore, title: sessionId });
      } else if (existing.title !== sessionId) {
        await this.browser.tabGroups.update(existing.id, { title: sessionId });
      }
      await this.browser.tabs.group({ tabIds: [tabId], groupId: existing.id });
      this.cacheGroup(sessionId, existing.id);
      return existing.id;
    }

    const groupId = await this.browser.tabs.group({ tabIds: [tabId] });
    const stored = await this.loadStoredColor(sessionId);
    const color =
      stored ?? TabHandlers.ACTIVE_GROUP_COLORS[this.colorIndex % TabHandlers.ACTIVE_GROUP_COLORS.length];
    if (!stored) {
      this.colorIndex++;
    }
    await this.browser.tabGroups.update(groupId, { title: sessionId, color });
    await this.saveStoredColor(sessionId, color);
    this.cacheGroup(sessionId, groupId);
    this.logger.log(`Created tab group ${groupId} (${color}) for session "${sessionId}"`);
    return groupId;
  }

  /**
   * Check if a tab belongs to a specific session's group, is ungrouped, or belongs to another session.
   * Returns 'own' | 'ungrouped' | 'other'.
   */
  private getTabOwnership(tab: chrome.tabs.Tab, sessionId: string): 'own' | 'ungrouped' | 'other' {
    const groupId = tab.groupId ?? -1;
    if (groupId === -1) return 'ungrouped';

    const sessionGroupId = this.sessionGroups.get(sessionId);
    if (sessionGroupId !== undefined && groupId === sessionGroupId) return 'own';

    if (this.groupSessions.has(groupId)) {
      return this.groupSessions.get(groupId) === sessionId ? 'own' : 'other';
    }

    // Unknown in cache — treat as ungrouped for claim (async title hydrate happens in assign/list paths)
    return 'ungrouped';
  }

  private handleGroupRemoved(groupId: number): void {
    const sessionId = this.groupSessions.get(groupId);
    if (sessionId) {
      this.groupSessions.delete(groupId);
      this.sessionGroups.delete(sessionId);
      this.logger.log(`Tab group ${groupId} removed — cleared session "${sessionId}" mapping`);
    }
  }

  private async loadColorStore(): Promise<Record<string, chrome.tabGroups.Color>> {
    const raw = await this.browser.storage.local.get([TabHandlers.COLOR_STORE_KEY]);
    const value = raw[TabHandlers.COLOR_STORE_KEY];
    return value && typeof value === 'object' ? { ...value } : {};
  }

  private async loadStoredColor(clientId: string): Promise<chrome.tabGroups.Color | null> {
    const store = await this.loadColorStore();
    const c = store[clientId];
    return c && c !== 'grey' ? c : null;
  }

  private async saveStoredColor(clientId: string, color: chrome.tabGroups.Color): Promise<void> {
    if (color === 'grey') return;
    const store = await this.loadColorStore();
    store[clientId] = color;
    await this.browser.storage.local.set({ [TabHandlers.COLOR_STORE_KEY]: store });
  }

  private async findGroupByClientId(clientId: string): Promise<chrome.tabGroups.TabGroup | null> {
    const cached = this.sessionGroups.get(clientId);
    if (cached !== undefined) {
      let stale = false;
      try {
        const g = await this.browser.tabGroups.get(cached);
        if (g?.title === clientId) return g;
        stale = true;
      } catch {
        stale = true;
      }
      if (stale) {
        this.sessionGroups.delete(clientId);
        this.groupSessions.delete(cached);
      }
    }
    const matches = await this.browser.tabGroups.query({ title: clientId });
    const g = matches[0] ?? null;
    if (g) {
      this.sessionGroups.set(clientId, g.id);
      this.groupSessions.set(g.id, clientId);
    }
    return g;
  }

  private cacheGroup(clientId: string, groupId: number): void {
    this.sessionGroups.set(clientId, groupId);
    this.groupSessions.set(groupId, clientId);
  }

  /**
   * Called when a session ends. Closes the tabs it created, ungroups the tabs it
   * only attached to (they belong to the human), and drops its state (#67).
   */
  async handleSessionDisconnect(sessionId: string, closeTabIds: number[] = []): Promise<{ success: boolean; message: string }> {
    for (const id of closeTabIds) {
      try {
        await this.browser.tabs.remove(id);
      } catch (err) {
        this.logger.log(`Tab ${id} already gone:`, err);
      }
    }

    const group = await this.findGroupByClientId(sessionId);
    if (group) {
      try {
        // Persist active color so a reclaimed group keeps it (no-op if grey / missing)
        if (group.color && group.color !== 'grey') {
          await this.saveStoredColor(sessionId, group.color);
        }
        const left = (await this.browser.tabs.query({})).filter(
          (t: any) => t.groupId === group.id && !closeTabIds.includes(t.id),
        );
        if (left.length) await this.browser.tabs.ungroup(left.map((t: any) => t.id));
      } catch (err) {
        this.logger.log(`Error releasing group for session "${sessionId}":`, err);
      }
      this.groupSessions.delete(group.id);
    }
    this.sessionGroups.delete(sessionId);
    this.ctx.deleteSession(sessionId);

    this.logger.log(`Session "${sessionId}" ended — closed ${closeTabIds.length} tab(s), released the rest`);
    return { success: true, message: `Released session "${sessionId}": closed ${closeTabIds.length} tab(s)` };
  }

  // ─── Core Tab Operations ───────────────────────────────────────

  /**
   * List all visible tabs. In multi-session mode, filters out tabs belonging
   * to other sessions' groups while showing own + ungrouped tabs.
   */
  async getTabs(params?: { _sessionId?: string }): Promise<{ tabs: TabInfo[]; attachedTabId: number | null }> {
    const sessionId = params?._sessionId;
    if (sessionId) {
      await this.findGroupByClientId(sessionId);
    }
    const sid = sessionId ?? null;
    const s = this.ctx.getSession(sid);

    const allTabs = await this.browser.tabs.query({});

    // Resolve window types for all tabs
    const windowCache = new Map<number, string>();
    for (const tab of allTabs) {
      if (tab.windowId && !windowCache.has(tab.windowId)) {
        try {
          const win = await (this.browser as any).windows.get(tab.windowId);
          windowCache.set(tab.windowId, win.type || 'normal');
        } catch {
          windowCache.set(tab.windowId, 'normal');
        }
      }
    }

    const tabs: TabInfo[] = allTabs
      .filter((tab) => {
        // No session filtering in single-client mode
        if (!sessionId) return true;
        const ownership = this.getTabOwnership(tab, sessionId);
        // Show own tabs + ungrouped tabs; hide other sessions' tabs
        return ownership !== 'other';
      })
      .map((tab, idx) => {
        const url = tab.url || '';
        const automatable = !url.startsWith('chrome://') && !url.startsWith('chrome-extension://') && !url.startsWith('about:');
        const windowType = windowCache.get(tab.windowId!) || 'normal';

        return {
          id: tab.id!,
          index: allTabs.indexOf(tab),
          title: tab.title || 'Untitled',
          url,
          automatable,
          attached: tab.id === s.attachedTabId,
          groupId: tab.groupId ?? -1,
          stealthMode: s.stealthTabs.get(tab.id!) ?? null,
          windowType,
          techStack: this.techStackInfo.get(tab.id!) || null,
        };
      });

    return { tabs, attachedTabId: s.attachedTabId };
  }

  /**
   * Create a new tab, auto-attach it, assign to the session's tab group,
   * and inject console/dialog handlers.
   */
  async createTab(params: { url?: string; activate?: boolean; stealth?: boolean; _sessionId?: string }): Promise<any> {
    const sid = params._sessionId ?? null;
    const s = this.ctx.getSession(sid);
    const url = params.url || 'about:blank';
    const activate = params.activate !== false;
    const stealth = params.stealth || false;

    // Chrome puts an unplaced tab in the last-focused window, and a popup cannot hold a tab group.
    const wins = (this.browser as any).windows;
    let tab: chrome.tabs.Tab;
    if (wins?.getLastFocused && wins?.create) {
      const win = await wins.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      if (win) {
        tab = await this.browser.tabs.create({ url, active: activate, windowId: win.id });
      } else {
        tab = (await wins.create({ type: 'normal', url, focused: activate })).tabs[0];
      }
    } else {
      tab = await this.browser.tabs.create({ url, active: activate });
    }

    s.attachedTabId = tab.id!;
    s.stealthMode = stealth;
    s.stealthTabs.set(tab.id!, stealth);
    this.ctx.persistSession();

    this.iconManager.setAttachedTab(tab.id!);
    this.iconManager.setStealthMode(stealth);

    // Assign to session's tab group
    let groupId: number | undefined;
    if (params._sessionId) {
      groupId = await this.assignTabToGroup(tab.id!, params._sessionId);
    }

    // Inject console/dialog handlers
    if (this.consoleInjector) await this.consoleInjector(tab.id!).catch(() => {});
    if (this.dialogInjector) await this.dialogInjector(tab.id!).catch(() => {});

    return {
      attachedTab: {
        id: tab.id,
        index: await this.flatIndexOf(tab.id!),
        title: tab.title || 'Untitled',
        url: tab.url || url,
        groupId: groupId ?? (tab.groupId ?? -1),
      },
      stealthMode: stealth,
    };
  }

  /**
   * Attach to an existing tab by index or ID. Enforces session boundaries:
   * tabs owned by another session cannot be selected. Ungrouped tabs are
   * claimed by adding them to the requesting session's group.
   */
  async selectTab(params: { index?: number; tabId?: number; activate?: boolean; stealth?: boolean; _sessionId?: string }): Promise<any> {
    const sid = params._sessionId ?? null;
    const s = this.ctx.getSession(sid);
    let tab: chrome.tabs.Tab;

    if (params.tabId !== undefined) {
      // ID-based selection (used by multiplexer context-switching)
      tab = await this.browser.tabs.get(params.tabId);
    } else if (params.index !== undefined) {
      // Index-based selection (backwards-compat for single-client)
      const allTabs = await this.browser.tabs.query({});
      if (params.index < 0 || params.index >= allTabs.length) {
        throw new Error(`Tab index ${params.index} out of range (0-${allTabs.length - 1})`);
      }
      tab = allTabs[params.index];
    } else {
      throw new Error('Either tabId or index is required');
    }

    const url = tab.url || '';

    if (url.startsWith('chrome://') || url.startsWith('chrome-extension://')) {
      throw new Error(`Cannot automate ${url} — Chrome internal pages are not accessible.`);
    }

    // Determine if this tab is in a normal window (grouping only works on normal windows)
    let isNormalWindow = true;
    try {
      const win = await (this.browser as any).windows.get(tab.windowId!);
      isNormalWindow = win.type === 'normal';
    } catch {}

    // Session boundary enforcement — skip grouping for popup windows
    if (params._sessionId && isNormalWindow) {
      const ownership = this.getTabOwnership(tab, params._sessionId);
      if (ownership === 'other') {
        throw new Error(`Tab belongs to another session's group. Cannot attach.`);
      }
      // Claim ungrouped tab by adding to session's group
      if (ownership === 'ungrouped') {
        await this.assignTabToGroup(tab.id!, params._sessionId);
      }
    }

    const stealth = params.stealth ?? s.stealthTabs.get(tab.id!) ?? false;

    s.attachedTabId = tab.id!;
    s.stealthMode = stealth;
    s.stealthTabs.set(tab.id!, stealth);
    this.ctx.persistSession();

    this.iconManager.setAttachedTab(tab.id!);
    this.iconManager.setStealthMode(stealth);

    if (params.activate !== false) {
      await this.browser.tabs.update(tab.id!, { active: true });
    }

    // Inject handlers
    if (this.consoleInjector) await this.consoleInjector(tab.id!).catch(() => {});
    if (this.dialogInjector) await this.dialogInjector(tab.id!).catch(() => {});

    return {
      attachedTab: {
        id: tab.id,
        index: await this.flatIndexOf(tab.id!),
        title: tab.title || 'Untitled',
        url,
        groupId: tab.groupId ?? -1,
        techStack: this.techStackInfo.get(tab.id!) || null,
      },
      stealthMode: stealth,
    };
  }

  /** Position of a tab in `tabs.query({})` — the one index space that `getTabs`,
   *  `selectTab` and `closeTab` share. Chrome's own `tab.index` is per-window, so two
   *  windows both have an index 0. -1 if the tab is already gone. */
  private async flatIndexOf(tabId: number): Promise<number> {
    const allTabs = await this.browser.tabs.query({});
    return allTabs.findIndex((t) => t.id === tabId);
  }

  /** Close a tab by tabId or index, or the attached tab when neither is given.
   *  `index` is a position in `tabs.query({})` — the space `getTabs` reports.
   *  Returns the id it closed so the daemon and server can tell whether the
   *  attached tab went away. */
  async closeTab(params?: { index?: number; tabId?: number; _sessionId?: string }): Promise<{ success: boolean; message: string; closedTabId: number }> {
    const sid = params?._sessionId ?? null;
    const s = this.ctx.getSession(sid);
    const index = params?.index;
    let target: chrome.tabs.Tab | null = null;
    let tabId: number;

    if (params?.tabId !== undefined) {
      target = await this.browser.tabs.get(params.tabId);
    } else if (index !== undefined) {
      const allTabs = await this.browser.tabs.query({});
      if (index < 0 || index >= allTabs.length) {
        throw new Error(`Tab index ${index} out of range`);
      }
      target = allTabs[index];
    }

    if (target) {
      // Session boundary enforcement — only for normal windows (popups can't be grouped)
      if (params?._sessionId) {
        let isNormalWindow = true;
        try {
          const win = await (this.browser as any).windows.get(target.windowId!);
          isNormalWindow = win.type === 'normal';
        } catch {}

        if (isNormalWindow) {
          const ownership = this.getTabOwnership(target, params._sessionId);
          if (ownership === 'other') {
            throw new Error(`Tab belongs to another session's group. Cannot close.`);
          }
        }
      }

      tabId = target.id!;
    } else if (s.attachedTabId) {
      tabId = s.attachedTabId;
    } else {
      const available = await this.browser.tabs.query({ windowType: 'normal' });
      const count = available.length;
      throw new Error(`No tab specified and no tab attached. ${count} tab${count !== 1 ? 's' : ''} available — use selectTab first or pass an index.`);
    }

    await this.browser.tabs.remove(tabId);
    this.handleTabClosed(tabId);

    return { success: true, message: `Tab closed`, closedTabId: tabId };
  }

  /** Clean up attachment, stealth tracking and tech-stack info for a closed tab.
   *  A close event names a tab, not a session, so every session that pointed at
   *  it has to be cleared — not just the one that happened to be current. */
  handleTabClosed(tabId: number): void {
    const orphaned: (string | null)[] = [];
    for (const [sessionId, s] of this.ctx.sessionEntries()) {
      if (s.attachedTabId === tabId) {
        s.attachedTabId = null;
        orphaned.push(sessionId);
      }
      s.stealthTabs.delete(tabId);
      s.cursorPositions.delete(tabId);
    }
    this.ctx.persistSession();
    this.techStackInfo.delete(tabId);
    if (orphaned.length > 0) this.iconManager.setAttachedTab(null);

    for (const sessionId of orphaned) {
      this.autoReattach(sessionId).catch(() => {});
    }
  }

  /**
   * Pick a recovery tab from the session's own Chrome tab group. A nameless
   * session has no group, so it owns nothing. Prefers the active tab in
   * `preferredWindowId`, then any active tab, then the last candidate.
   */
  private async pickOwnedTab(sessionId: string | null, preferredWindowId?: number): Promise<chrome.tabs.Tab | null> {
    if (sessionId === null) return null;
    const group = await this.findGroupByClientId(sessionId);
    if (!group) return null;
    const candidates = (await this.browser.tabs.query({})).filter((t) =>
      t.id && t.url && t.groupId === group.id &&
      !t.url.startsWith('chrome://') && !t.url.startsWith('chrome-extension://') && !t.url.startsWith('about:')
    );
    return (
      (preferredWindowId !== undefined
        ? candidates.find((t) => t.active && t.windowId === preferredWindowId)
        : undefined) ??
      candidates.find((t) => t.active) ??
      candidates[candidates.length - 1] ??
      null
    );
  }

  /**
   * Attempt to reattach one session to a tab it owns after its attached tab
   * is closed. Silently does nothing if it owns none.
   */
  private async autoReattach(sessionId: string | null): Promise<void> {
    try {
      const target = await this.pickOwnedTab(sessionId);
      if (!target) return;

      this.ctx.getSession(sessionId).attachedTabId = target.id!;
      this.ctx.persistSession();
      this.iconManager.setAttachedTab(target.id!);
      this.logger.log(`Auto-reattached to tab ${target.id} (${target.url})`);
    } catch {
      // Best-effort — don't break the close flow
    }
  }
}
