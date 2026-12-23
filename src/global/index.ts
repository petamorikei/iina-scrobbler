// Global entry: one instance per IINA process. Owns the Last.fm session, the Plugin
// menu, the scrobble queue and sending. Receives nowplaying / scrobble messages from
// the main entries (main → global only; research.md §8.1).
import { LastFm } from "../services/lastfm/lastfm.ts";
import type { SendResult } from "../services/types.ts";
import { HAS_LASTFM_CREDENTIALS, LASTFM_API_KEY, LASTFM_API_SECRET } from "../shared/build-config.ts";
import { iinaHttp } from "../shared/iina-http.ts";
import { createLogger } from "../shared/log.ts";
import { decode } from "../shared/messages.ts";
import { getBool, getString, PrefKey, setAndSync } from "../shared/prefs.ts";
import { AuthController } from "./auth.ts";
import { ScrobbleQueue, type Storage } from "./queue.ts";
import { Sender } from "./sender.ts";
import { SessionStore } from "./session-store.ts";

const { menu, global, file, utils } = iina;
const log = createLogger("global");

const QUEUE_PATH = "@data/queue.json";
// IINA prefixes the service with the plugin identifier. The name is fixed (not the Last.fm
// user): IINA looks an item up by service and name but updates it by service only.
const KEYCHAIN_SERVICE = "Last.fm session";
const KEYCHAIN_NAME = "default";

const lastfm = new LastFm(iinaHttp, { apiKey: LASTFM_API_KEY, apiSecret: LASTFM_API_SECRET });

// ---- session ----

// Only the global entry touches the keychain: macOS may ask for permission each time.
const sessionStore = new SessionStore({
  keychain: {
    read: () => utils.keychainRead(KEYCHAIN_SERVICE, KEYCHAIN_NAME),
    write: (value) => utils.keychainWrite(KEYCHAIN_SERVICE, KEYCHAIN_NAME, value),
  },
  prefs: {
    get: () => ({ legacySessionKey: getString(PrefKey.SessionKey), userName: getString(PrefKey.SessionName) }),
    set({ legacySessionKey, userName, connected }) {
      setAndSync({
        ...(legacySessionKey !== undefined && { [PrefKey.SessionKey]: legacySessionKey }),
        ...(userName !== undefined && { [PrefKey.SessionName]: userName }),
        ...(connected !== undefined && { [PrefKey.Connected]: connected }),
      });
    },
  },
  log,
});

/** What the menu shows about the session; the key itself is only in lastfm.session. */
let account: { userName: string; problem: "unreadable" | "not-saved" | null } = { userName: "", problem: null };

const loadSession = (): void => {
  const s = sessionStore.load();
  lastfm.session = s.status === "connected" ? s.sessionKey : null;
  account = {
    userName: s.status === "disconnected" ? "" : s.userName,
    problem: s.status === "unreadable" ? "unreadable" : null,
  };
};

loadSession();

// ---- queue and sending ----

const storage: Storage = {
  read: () => (file.exists(QUEUE_PATH) ? (file.read(QUEUE_PATH, {}) ?? null) : null),
  write: (content) => file.write(QUEUE_PATH, content),
  backupCorrupt(content) {
    const path = `@data/queue.corrupt-${Date.now()}.json`;
    file.write(path, content);
    log.error(`queue file was unreadable; kept a copy as ${path} and started a new queue`);
  },
};

const queue = new ScrobbleQueue(storage);

const sender = new Sender(lastfm, queue, {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as string),
  log,
  onAuthError: (detail) => disconnect(`session rejected, ${detail}`),
  onQueueChange: () => rebuildMenu(),
  requireRecognition: () => !getBool(PrefKey.ScrobbleUnrecognized, false),
});

/** Runs a sender operation without letting a rejection go unnoticed. */
const send = (op: () => Promise<void>): void => {
  op().catch((e: unknown) => log.error(`sending failed: ${e instanceof Error ? e.message : String(e)}`));
};

// ---- auth ----

const auth = new AuthController(lastfm, log, {
  onApproved(sessionKey, userName) {
    lastfm.session = sessionKey;
    const saved = sessionStore.save(sessionKey, userName);
    account = { userName, problem: saved ? null : "not-saved" };
    if (!saved) log.error("could not save the session key to the Keychain; connect again after restarting IINA");
    rebuildMenu();
    send(() => sender.retryNow());
  },
  onStateChange: () => rebuildMenu(),
});

const disconnect = (reason: string): void => {
  lastfm.session = null;
  account = { userName: "", problem: null };
  if (!sessionStore.clear()) log.error("could not remove the session key from the Keychain");
  log.info(`Last.fm: disconnected (${reason})`);
  rebuildMenu();
};

/** Menu action after the user has unlocked the Keychain or allowed access. */
const reloadSession = (): void => {
  loadSession();
  rebuildMenu();
  if (lastfm.session) send(() => sender.retryNow());
};

// ---- menu ----

/** A disabled, informational menu item. IINA treats a null action as "no action"
 * (JavascriptAPIMenu.swift); the type definition wrongly disallows null. */
const label = (title: string): IINA.MenuItem => {
  return menu.item(title, null as unknown as undefined, { enabled: false });
};

const buildMenu = (): void => {
  menu.removeAllItems();
  addMenuItems();
};

let menuRefreshPending = false;

/**
 * Rebuilds the Plugin menu items and shows them (menu.forceUpdate()), from a timer.
 *
 * The timer matters: HTTP answers are handled on a background thread that holds the
 * JavaScript lock. forceUpdate() called there waits for the main thread, which in turn
 * needs that lock to free the old menu items, and IINA hangs. Timers run on the main
 * thread (research.md §8.10).
 *
 * Not to be called while this script is first being evaluated: forceUpdate() reads
 * PlayerCore.active, which creates the first player and its plugin instance before IINA
 * has stored this global instance (JavascriptPlugin.plugin.globalInstance). That player is
 * then bound to no global entry and every postMessage from it is silently dropped
 * (research.md §8.5.3). Use buildMenu there.
 */
const rebuildMenu = (): void => {
  if (menuRefreshPending) return;
  menuRefreshPending = true;
  setTimeout(() => {
    menuRefreshPending = false;
    buildMenu();
    menu.forceUpdate();
  }, 0);
};

const addMenuItems = (): void => {
  if (!HAS_LASTFM_CREDENTIALS) {
    menu.addItem(label("Last.fm: API key missing in this build"));
    return;
  }
  const state = auth.current;
  if (lastfm.session) {
    menu.addItem(label(`Last.fm: connected as ${account.userName || "(unknown user)"}`));
    if (account.problem === "not-saved") {
      menu.addItem(label("Could not save to the Keychain: connect again after restarting IINA"));
    }
  } else if (state.kind === "waiting" || state.kind === "starting") {
    menu.addItem(label("Last.fm: waiting for approval in the browser…"));
    menu.addItem(menu.item("Open the Last.fm approval page again", () => void auth.start()));
    menu.addItem(menu.item("Cancel connecting to Last.fm", () => auth.cancel()));
  } else {
    if (state.lastError) menu.addItem(label(`Last.fm: connection failed (${state.lastError})`));
    if (account.problem === "unreadable") {
      menu.addItem(label(`Last.fm: cannot read the session of ${account.userName} from the Keychain`));
      menu.addItem(menu.item("Read the Keychain again", () => reloadSession()));
      menu.addItem(menu.item("Reconnect to Last.fm…", () => void auth.start()));
    } else {
      menu.addItem(menu.item("Connect to Last.fm…", () => void auth.start()));
    }
  }

  const pending = safeCount();
  if (pending > 0) {
    const retryAt = sender.retryAt;
    const when = retryAt ? `, retrying in ${Math.max(1, Math.ceil((retryAt - Date.now()) / 60_000))} min` : "";
    menu.addItem(label(`Pending scrobbles: ${pending}${lastfm.session ? when : " (connect to send)"}`));
    if (lastfm.session) menu.addItem(menu.item("Send pending scrobbles now", () => send(() => sender.retryNow())));
  }

  if (lastfm.session) menu.addItem(menu.item("Disconnect from Last.fm", () => disconnect("by user")));
};

const safeCount = (): number => {
  try {
    return queue.count(lastfm.id);
  } catch {
    return 0;
  }
};

// ---- messages from main entries ----

/**
 * Registers a message handler that runs outside the cross-context call from the main
 * entry (setTimeout), and logs instead of losing exceptions as unhandled rejections.
 */
const onMessage = (name: string, handler: (raw: unknown) => Promise<void>): void => {
  global.onMessage(name, (raw) => {
    setTimeout(() => {
      handler(raw).catch((e: unknown) =>
        log.error(`${name} handler failed: ${e instanceof Error ? e.message : String(e)}`),
      );
    }, 0);
  });
};

const logNowPlaying = (what: string, r: SendResult): void => {
  const detail = [r.code !== undefined ? `code ${r.code}` : "", r.message ?? ""].filter(Boolean).join(", ");
  const line = `nowplaying ${r.status}: ${what}${detail ? ` (${detail})` : ""}`;
  if (r.status === "ok") log.info(line);
  else log.warn(line);
  // Error 9: the session was revoked on last.fm. "not connected" carries no code.
  if (r.status === "auth-error" && r.code !== undefined) disconnect(`session rejected, ${detail}`);
};

onMessage("nowplaying", async (raw) => {
  const msg = decode("nowplaying", raw);
  if (!msg) return log.warn("ignored a malformed nowplaying message");
  if (!lastfm.session) return;
  // Not queued: a late "now playing" is meaningless.
  logNowPlaying(`${msg.track.artist} - ${msg.track.track}`, await lastfm.nowPlaying(msg.track));
});

onMessage("scrobble", async (raw) => {
  const msg = decode("scrobble", raw);
  if (!msg) return log.warn("ignored a malformed scrobble message");
  // Messages from v0.1.0 main entries carry no flag: treat them as checked.
  queue.add(lastfm.id, msg.entry, Date.now(), msg.verified !== false);
  log.info(
    `queued scrobble: ${msg.entry.artist} - ${msg.entry.track}${msg.verified === false ? " (not checked yet)" : ""}`,
  );
  await sender.flush();
});

// ---- startup ----

buildMenu(); // no forceUpdate during load; see rebuildMenu
const loadedState = lastfm.session
  ? "connected"
  : account.problem === "unreadable"
    ? "keychain unreadable"
    : "not connected";
log.info(`loaded (Last.fm ${loadedState}, ${safeCount()} queued)`);
// Send what an earlier run left behind. Deferred: flushing refreshes the menu, which
// must not happen during load.
setTimeout(() => send(() => sender.flush()), 3_000);
