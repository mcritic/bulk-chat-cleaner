"use strict";

/**
 * Selectors and endpoints are best-effort against ChatGPT's current DOM/API,
 * which is undocumented and can change without notice. Keeping them isolated
 * here means a future breakage is a one-place fix, not a rewrite.
 */
const CONFIG = {
  CHAT_LINK_SELECTOR: 'a[href^="/c/"]',
  // ChatGPT renamed the section from "Chats" to "Recents"; match either so
  // an A/B rollout or a rename back doesn't break us again.
  CHATS_HEADER_TEXTS: ["Chats", "Recents"],
  // Old sidebar: an <h2> inside the toggle. Current one: a toggle button
  // marked with this data attribute, title in a child span.
  CHATS_HEADER_SELECTOR: "h2, button[data-app-action-sidebar-section-toggle]",
  SESSION_ENDPOINT: "https://chatgpt.com/api/auth/session",
  CONVERSATION_ENDPOINT: (id) => `https://chatgpt.com/backend-api/conversation/${id}`,
  // Tried in order. The last one is the generic in-app link to the home
  // screen, as a fallback in case the test id goes away; any of them is still
  // an SPA navigation, unlike the hard location.assign last resort.
  NEW_CHAT_BUTTON_SELECTORS: ['a[data-testid="create-new-chat-button"]', 'nav a[href="/"]', 'a[href="/"]'],
  PROCESSED_ATTR: "data-cgpt-bulk-processed",
  // Whole sidebar row. Was an <li>; now a div marked with this attribute.
  CHAT_ROW_SELECTOR: "li, [data-sidebar-cycle-item]",
  SCAN_DEBOUNCE_MS: 250,
  // Minimum gap between starting consecutive deletes. Also spaces out their
  // completions, so the progress list strikes through one by one instead
  // of in a blink.
  MIN_STEP_MS: 250,
  // Deletes in flight at once. Each one takes several seconds server-side;
  // kept low so a bulk run doesn't look like a burst to rate limiting.
  DELETE_CONCURRENCY: 4,
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractConversationId(href) {
  const path = new URL(href, location.origin).pathname;
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] || null;
}

/**
 * ChatGPT briefly renders both the pre-hydration and post-fetch versions of
 * a sidebar row during its initial load, so a checkbox can end up bound to a
 * container that's a stale duplicate of the live one. Hiding by re-querying
 * the DOM for the id at delete time (instead of trusting the container
 * reference captured when the checkbox was checked) means a stale reference
 * can never leave a "ghost" row behind.
 *
 * Hidden, not removed: we deleted through the raw API, not ChatGPT's own
 * delete button, so its React tree never learns the node is gone. Calling
 * .remove() ourselves leaves React holding a reference to a detached node;
 * the next unrelated list re-render (a message elsewhere, a reorder) then
 * has React try to insertBefore/removeChild against that stale reference,
 * throw, and blank the whole sidebar until reload. Hiding via CSS leaves
 * the DOM shape untouched, so React's tree never goes out of sync.
 */
function removeAllElementsForConversation(id) {
  document.querySelectorAll(CONFIG.CHAT_LINK_SELECTOR).forEach((link) => {
    if (extractConversationId(link.getAttribute("href")) !== id) return;
    const container = link.closest(CONFIG.CHAT_ROW_SELECTOR) || link.parentElement;
    container.classList.add("cgpt-bulk-hidden");
  });
}

/**
 * True when the deleted id is the conversation currently open in the main
 * pane, i.e. its message list is still on screen even though the sidebar
 * entry is now hidden.
 */
function isViewingConversation(id) {
  return extractConversationId(location.pathname) === id;
}

/**
 * Mirrors what ChatGPT's own "Delete" does when you delete the chat you're
 * currently viewing: it doesn't reload the page, it clicks its own "New
 * chat" sidebar link, which is a plain in-app navigation to "/" (confirmed
 * by watching its network calls — a DELETE, then the same home-screen
 * fetches a manual "New chat" click triggers, no document reload). Driving
 * that same element keeps us on the exact same code path ChatGPT itself
 * uses, instead of guessing at its router internals with history.pushState
 * or a hard location.assign, either of which risks leaving its client-side
 * state out of sync with the URL.
 */
function navigateAwayFromDeletedChat() {
  for (const selector of CONFIG.NEW_CHAT_BUTTON_SELECTORS) {
    const newChatLink = document.querySelector(selector);
    if (newChatLink) {
      newChatLink.click();
      return;
    }
  }
  location.assign("/");
}

/**
 * Chrome doesn't re-inject content scripts into already-open tabs when the
 * extension is reloaded or updated: the old copy keeps running, orphaned,
 * with chrome.runtime.id gone and parts of the UI quietly broken. Checking
 * this lets that orphaned copy tell the user to reload instead of failing
 * silently.
 */
function isExtensionContextValid() {
  try {
    return Boolean(chrome.runtime && chrome.runtime.id);
  } catch {
    return false;
  }
}

/**
 * The chat list's section header (titled "Chats" or "Recents") is a collapse
 * toggle sitting, possibly via single-child wrappers, as the first child of a
 * row that also holds a trailing slot for the section's own controls. We
 * piggyback on that trailing slot for the delete button instead of a class
 * selector, since utility class names churn far more often than this
 * structural relationship does.
 */
function findChatsHeaderTrailingContainer() {
  const headers = document.querySelectorAll(CONFIG.CHATS_HEADER_SELECTOR);
  for (const h of headers) {
    if (!CONFIG.CHATS_HEADER_TEXTS.includes(h.textContent.trim())) continue;
    let node = h.closest("button") || h;
    while (node.parentElement && node.parentElement.children.length === 1) {
      node = node.parentElement;
    }
    const row = node.parentElement;
    const trailing = row && row.children[1];
    if (trailing) return trailing;
  }
  return null;
}

/**
 * Wraps chrome.storage.sync so the rest of the content script can read the
 * current settings synchronously and react when the options page changes
 * them, without every call site awaiting storage itself.
 */
class SettingsStore {
  constructor() {
    this._values = { ...CGPT_BULK_SETTINGS_DEFAULTS };
  }

  async load() {
    const stored = await chrome.storage.sync.get(CGPT_BULK_SETTINGS_DEFAULTS);
    this._values = { ...CGPT_BULK_SETTINGS_DEFAULTS, ...stored };
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "sync") return;
      for (const key of Object.keys(CGPT_BULK_SETTINGS_DEFAULTS)) {
        if (changes[key]) this._values[key] = changes[key].newValue;
      }
    });
  }

  get deleteThrottleMs() {
    return this._values.deleteThrottleMs;
  }
}

/**
 * Caches the session access token in memory only (never persisted) and
 * refreshes it on demand when the API reports it stale.
 */
class AuthTokenProvider {
  constructor() {
    this._token = null;
    this._pending = null;
  }

  // Deletes run concurrently, so several callers can ask at once; share one
  // in-flight session request instead of each firing their own.
  async getToken(forceRefresh = false) {
    if (this._token && !forceRefresh) return this._token;
    if (!this._pending) {
      this._pending = this._fetchToken().finally(() => {
        this._pending = null;
      });
    }
    return this._pending;
  }

  async _fetchToken() {
    const res = await fetch(CONFIG.SESSION_ENDPOINT, { credentials: "include" });
    if (!res.ok) throw new Error(`Failed to load session (HTTP ${res.status})`);
    const data = await res.json();
    if (!data.accessToken) throw new Error("Session response had no accessToken");
    this._token = data.accessToken;
    return this._token;
  }
}

/**
 * Single source of truth for the current selection. UI pieces subscribe
 * instead of reading each other's DOM state directly.
 *
 * Keyed by the anchor element itself, not by conversation id: a brand-new
 * chat's sidebar link starts out with a client-side placeholder id (e.g.
 * "WEB:<uuid>") that ChatGPT swaps for the real server id on the same DOM
 * node once the conversation is confirmed. Caching the id at check-time
 * would freeze in that placeholder — every delete request for a chat
 * created in the current session would silently 400. The anchor reference
 * stays valid across that swap, so resolving the id from it lazily (right
 * before the delete request, in handleConfirm) always gets the current one.
 */
class SelectionStore {
  constructor() {
    this._entries = new Map(); // link -> { title }
    this._listeners = new Set();
  }

  toggle(link, title, checked) {
    if (checked) {
      this._entries.set(link, { title });
    } else {
      this._entries.delete(link);
    }
    this._notify();
  }

  delete(link) {
    this._entries.delete(link);
    this._notify();
  }

  clear() {
    this._entries.clear();
    this._notify();
  }

  get size() {
    return this._entries.size;
  }

  entries() {
    return [...this._entries.entries()].map(([link, v]) => ({ link, ...v }));
  }

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _notify() {
    for (const fn of this._listeners) fn(this.entries());
  }
}

/**
 * Walks the sidebar for chat links and injects a checkbox next to each one
 * that hasn't been processed yet. Re-run on every DOM mutation because
 * ChatGPT's virtualized/React-rendered list can wipe injected nodes.
 */
class SidebarInjector {
  constructor(selectionStore, onScan) {
    this._selectionStore = selectionStore;
    this._onScan = onScan;
    this._scanScheduled = false;
  }

  start() {
    this._scan();
    const observer = new MutationObserver(() => this._scheduleScan());
    observer.observe(document.body, { childList: true, subtree: true });
  }

  _scheduleScan() {
    if (this._scanScheduled) return;
    this._scanScheduled = true;
    setTimeout(() => {
      this._scanScheduled = false;
      this._scan();
    }, CONFIG.SCAN_DEBOUNCE_MS);
  }

  _scan() {
    const links = document.querySelectorAll(CONFIG.CHAT_LINK_SELECTOR);
    for (const link of links) {
      const container = link.closest(CONFIG.CHAT_ROW_SELECTOR) || link.parentElement;
      if (!container || container.hasAttribute(CONFIG.PROCESSED_ATTR)) continue;
      this._inject(link, container);
    }
    // Re-run after every scan, not just once at startup: React can replace
    // the header row (e.g. collapsing/expanding the section) and detach our
    // button along with it.
    this._onScan && this._onScan();
  }

  _inject(link, container) {
    // Just a validity check here (bail out on malformed hrefs) — the id
    // itself is deliberately not captured into the closure below, since it
    // can still change on this exact node after this point (see
    // SelectionStore's comment).
    if (!extractConversationId(link.getAttribute("href"))) return;

    container.setAttribute(CONFIG.PROCESSED_ATTR, "true");

    const wrapper = document.createElement("span");
    wrapper.className = "cgpt-bulk-checkbox-wrapper";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "cgpt-bulk-checkbox";
    // Only stopPropagation, no preventDefault: the link's SPA navigation is
    // wired through a React click handler that never fires once bubbling is
    // stopped here, and preventDefault would cancel the checkbox's own
    // native toggle since the checkbox itself is the click target.
    checkbox.addEventListener("click", (e) => e.stopPropagation());
    checkbox.addEventListener("change", () => {
      const title = link.textContent.trim() || "Untitled chat";
      this._selectionStore.toggle(link, title, checkbox.checked);
    });

    wrapper.appendChild(checkbox);
    // Prepended as a flex child of the link (the link is already
    // display:flex in ChatGPT's own layout), so it takes its place in the
    // row instead of needing absolute positioning that could overlap text.
    link.prepend(wrapper);
  }
}

/**
 * Lives in the trailing slot of the "Chats" section header, next to the
 * title, rather than floating over the page. Call ensureMounted() after
 * every sidebar scan since a re-rendered header row detaches it.
 */
class HeaderDeleteButton {
  constructor(onClick) {
    this._stale = false;
    this._el = document.createElement("button");
    this._el.id = "cgpt-bulk-delete-header-btn";
    this._el.type = "button";
    this._el.addEventListener("click", () => {
      if (this._stale || !isExtensionContextValid()) {
        location.reload();
        return;
      }
      onClick();
    });
  }

  /**
   * Turns the button into a permanent "Reload page" prompt. Styled inline
   * rather than via content.css, since Chrome may already have pulled the
   * old extension's stylesheet out of the page by the time we get here.
   */
  markStale() {
    if (this._stale) return;
    this._stale = true;
    this._el.textContent = "Reload page";
    this._el.title = "Bulk Chat Cleaner was updated or reloaded. Reload this page to keep using it.";
    Object.assign(this._el.style, {
      display: "inline-flex",
      alignItems: "center",
      padding: "3px 10px",
      border: "none",
      borderRadius: "9999px",
      background: "#f59e0b",
      color: "#fff",
      fontSize: "12px",
      fontWeight: "600",
      whiteSpace: "nowrap",
      cursor: "pointer",
    });
  }

  ensureMounted() {
    if (this._el.isConnected) return;
    const anchor = findChatsHeaderTrailingContainer();
    if (anchor) anchor.appendChild(this._el);
  }

  update(entries) {
    if (this._stale) return;
    if (entries.length === 0) {
      this._el.classList.remove("cgpt-bulk-visible");
      return;
    }
    this._el.textContent = `Delete (${entries.length})`;
    this._el.classList.add("cgpt-bulk-visible");
  }
}

/**
 * Confirmation dialog rendered inside a Shadow DOM so ChatGPT's page styles
 * can't leak in (and ours can't leak out). The chat list scrolls internally;
 * the dialog box itself has a fixed max-height and never grows past it.
 */
class ConfirmDeleteModal {
  constructor() {
    this._host = document.createElement("div");
    document.body.appendChild(this._host);
    this._shadow = this._host.attachShadow({ mode: "open" });
    this._shadow.innerHTML = this._template();
    this._overlay = this._shadow.querySelector(".overlay");
    this._list = this._shadow.querySelector(".chat-list");
    this._status = this._shadow.querySelector(".status");
    this._cancelBtn = this._shadow.querySelector(".btn-cancel");
    this._confirmBtn = this._shadow.querySelector(".btn-confirm");
    this._overlay.addEventListener("click", (e) => {
      if (e.target === this._overlay) this._close();
    });
    // While busy, this button doubles as "Stop": it can't cancel a request
    // already in flight, but it flags the loop in handleConfirm to bail out
    // before starting the next one instead of running to completion.
    this._cancelBtn.addEventListener("click", () => {
      if (this._busy) {
        this._aborted = true;
        this._cancelBtn.disabled = true;
      } else {
        this._close();
      }
    });
  }

  open(entries, onConfirm) {
    this._list.innerHTML = "";
    entries.forEach((entry, index) => {
      const item = document.createElement("li");
      item.textContent = entry.title;
      item.dataset.index = String(index);
      this._list.appendChild(item);
    });
    this._status.textContent = "";
    this._busy = false;
    this._aborted = false;
    this._confirmBtn.disabled = false;
    this._cancelBtn.disabled = false;
    this._cancelBtn.textContent = "Cancel";
    this._confirmBtn.onclick = () => onConfirm(entries, this);
    this._overlay.classList.add("visible");
  }

  get aborted() {
    return this._aborted;
  }

  setBusy(message) {
    this._busy = true;
    this._status.textContent = message;
    this._confirmBtn.disabled = true;
    // Deletes already in flight keep reporting progress after Stop; don't
    // re-enable the button they already used up.
    this._cancelBtn.disabled = this._aborted;
    this._cancelBtn.textContent = "Stop";
  }

  finish(message) {
    this._busy = false;
    this._status.textContent = message;
    this._confirmBtn.disabled = true;
    this._cancelBtn.disabled = false;
    this._cancelBtn.textContent = "Close";
  }

  markDeleted(index) {
    const item = this._list.querySelector(`li[data-index="${index}"]`);
    if (item) item.classList.add("done");
  }

  markFailed(index) {
    const item = this._list.querySelector(`li[data-index="${index}"]`);
    if (item) item.classList.add("failed");
  }

  close() {
    this._close();
  }

  _close() {
    this._overlay.classList.remove("visible");
  }

  _template() {
    return `
      <style>
        .overlay {
          display: none;
          position: fixed;
          inset: 0;
          z-index: 2147483001;
          background: rgba(0, 0, 0, 0.5);
          align-items: center;
          justify-content: center;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        .overlay.visible { display: flex; }
        .modal {
          width: 420px;
          max-height: 480px;
          display: flex;
          flex-direction: column;
          background: #1f1f1f;
          color: #f5f5f5;
          border-radius: 12px;
          box-shadow: 0 10px 40px rgba(0, 0, 0, 0.4);
          overflow: hidden;
        }
        .modal-header {
          padding: 16px 20px 8px;
          font-size: 16px;
          font-weight: 600;
          flex: 0 0 auto;
        }
        .modal-subtext {
          padding: 0 20px 12px;
          font-size: 13px;
          color: #b3b3b3;
          flex: 0 0 auto;
        }
        .chat-list {
          list-style: none;
          margin: 0;
          padding: 0 20px;
          overflow-y: auto;
          flex: 1 1 auto;
          min-height: 0;
          border-top: 1px solid #333;
          border-bottom: 1px solid #333;
        }
        .chat-list li {
          padding: 8px 0;
          border-bottom: 1px solid #2b2b2b;
          font-size: 14px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
        .chat-list li:last-child { border-bottom: none; }
        .chat-list li.done { color: #6b7280; text-decoration: line-through; }
        .chat-list li.failed { color: #f87171; }
        .status {
          padding: 8px 20px 0;
          font-size: 13px;
          color: #b3b3b3;
          min-height: 18px;
          flex: 0 0 auto;
        }
        .modal-actions {
          padding: 16px 20px;
          display: flex;
          justify-content: flex-end;
          gap: 10px;
          flex: 0 0 auto;
        }
        button {
          font-family: inherit;
          font-size: 14px;
          font-weight: 600;
          border-radius: 8px;
          padding: 8px 16px;
          border: none;
          cursor: pointer;
        }
        .btn-cancel { background: #3a3a3a; color: #f5f5f5; }
        .btn-cancel:hover { background: #4a4a4a; }
        .btn-confirm { background: #ef4444; color: #fff; }
        .btn-confirm:hover { background: #dc2626; }
        button:disabled { opacity: 0.6; cursor: not-allowed; }
      </style>
      <div class="overlay">
        <div class="modal" role="dialog" aria-modal="true">
          <div class="modal-header">Delete selected chats?</div>
          <div class="modal-subtext">This will permanently remove the following chats:</div>
          <ul class="chat-list"></ul>
          <div class="status"></div>
          <div class="modal-actions">
            <button type="button" class="btn-cancel">Cancel</button>
            <button type="button" class="btn-confirm">Delete</button>
          </div>
        </div>
      </div>
    `;
  }
}

class DeletionService {
  constructor(tokenProvider) {
    this._tokenProvider = tokenProvider;
  }

  async deleteOne(id, { retryOnAuthFailure = true } = {}) {
    const token = await this._tokenProvider.getToken();
    const res = await fetch(CONFIG.CONVERSATION_ENDPOINT(id), {
      method: "PATCH",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ is_visible: false }),
    });

    if (res.status === 401 && retryOnAuthFailure) {
      await this._tokenProvider.getToken(true);
      return this.deleteOne(id, { retryOnAuthFailure: false });
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
}

async function main() {
  const settingsStore = new SettingsStore();
  await settingsStore.load();

  const selectionStore = new SelectionStore();
  const tokenProvider = new AuthTokenProvider();
  const deletionService = new DeletionService(tokenProvider);
  const modal = new ConfirmDeleteModal();

  const headerButton = new HeaderDeleteButton(() => {
    modal.open(selectionStore.entries(), handleConfirm);
  });
  selectionStore.onChange((entries) => headerButton.update(entries));

  async function handleConfirm(entries) {
    let deleted = 0;
    const failed = [];
    const inFlight = new Set();
    // Navigating away is deferred until every delete has landed: doing it
    // mid-run re-renders the sidebar under the remaining deletes, and if it
    // falls back to a hard navigation it reloads the page and kills them.
    let deletedViewedId = null;

    const updateStatus = () => {
      const done = deleted + failed.length;
      modal.setBusy(`Deleted ${done} of ${entries.length}...`);
    };

    const deleteEntry = async (entry, index) => {
      try {
        // Resolved now, not at selection time: this is the same anchor node
        // the checkbox was attached to, but its href may have moved from a
        // placeholder id to the real one since then (see SelectionStore).
        const id = extractConversationId(entry.link.getAttribute("href"));
        if (!id) throw new Error("Could not resolve conversation id");
        const viewingDeletedChat = isViewingConversation(id);
        await deletionService.deleteOne(id);
        modal.markDeleted(index);
        removeAllElementsForConversation(id);
        selectionStore.delete(entry.link);
        if (viewingDeletedChat) deletedViewedId = id;
        deleted += 1;
      } catch (err) {
        modal.markFailed(index);
        failed.push(entry.title);
      }
      updateStatus();
    };

    // A single delete takes seconds server-side, so running them one by one
    // made even a handful of chats crawl. Instead, launch them staggered by
    // MIN_STEP_MS (or the user's throttle, if larger) with a cap on how many
    // are in flight: completions arrive spaced out the same way, so the list
    // still strikes through one by one rather than in bursts.
    updateStatus();
    for (let index = 0; index < entries.length; index++) {
      if (modal.aborted) break;
      while (inFlight.size >= CONFIG.DELETE_CONCURRENCY) {
        await Promise.race(inFlight);
      }
      if (modal.aborted) break;
      const task = deleteEntry(entries[index], index).finally(() => inFlight.delete(task));
      inFlight.add(task);
      if (index < entries.length - 1) {
        await sleep(Math.max(settingsStore.deleteThrottleMs, CONFIG.MIN_STEP_MS));
      }
    }
    // Stop can't cancel requests already sent; let them land so the list
    // and summary reflect what actually happened.
    await Promise.all(inFlight);

    // Only if still there: the user may have clicked elsewhere meanwhile.
    if (deletedViewedId && isViewingConversation(deletedViewedId)) navigateAwayFromDeletedChat();

    const stopped = modal.aborted && deleted + failed.length < entries.length;
    const summary = stopped
      ? `Stopped: deleted ${deleted} of ${entries.length}.`
      : failed.length === 0
        ? `Deleted ${deleted} chat(s).`
        : `Deleted ${deleted} chat(s). Failed: ${failed.length}.`;
    modal.finish(summary);

    if (!stopped) {
      setTimeout(() => modal.close(), failed.length === 0 ? 800 : 2500);
    }
  }

  new SidebarInjector(selectionStore, () => {
    headerButton.ensureMounted();
    if (!isExtensionContextValid()) headerButton.markStale();
  }).start();
}

main();
