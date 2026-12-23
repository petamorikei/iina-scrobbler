// Keeps the Last.fm session key in the macOS Keychain and moves it there from the plugin
// preferences, where v0.2.0 and earlier stored it (docs/design.md §2.4).
// Keychain and preferences are injected so the logic can be tested on Node.
//
// Never log a session key here, not even a part of it.

/**
 * Written over the session key to disconnect. IINA has no API to delete an item, and
 * overwriting with an empty string does not work: the update reports success but the old
 * value stays (docs/research.md §8.9).
 */
export const NO_SESSION = "(disconnected)";

export interface Keychain {
  /** false on any failure; "no such item" and "access denied" look the same. */
  read(): string | false;
  write(value: string): boolean;
}

export interface SessionPrefs {
  /** The session key stored by v0.2.0 and earlier; "" when there is none. */
  legacySessionKey: string;
  userName: string;
  /** Read by the main entries, which must not touch the keychain themselves. */
  connected: boolean;
}

export interface SessionStoreDeps {
  keychain: Keychain;
  prefs: {
    get(): Pick<SessionPrefs, "legacySessionKey" | "userName">;
    /** Changes the given values and writes them to disk. */
    set(values: Partial<SessionPrefs>): void;
  };
  log: { info(msg: string): void; warn(msg: string): void; error(msg: string): void };
}

export type LoadedSession =
  | { status: "connected"; sessionKey: string; userName: string }
  | { status: "disconnected" }
  /** There should be a session key, but the keychain did not return one. */
  | { status: "unreadable"; userName: string };

export class SessionStore {
  private readonly deps: SessionStoreDeps;

  constructor(deps: SessionStoreDeps) {
    this.deps = deps;
  }

  /** Reads the session, migrating it from the preferences first if needed. */
  load(): LoadedSession {
    const session = this.find();
    this.deps.prefs.set({ connected: session.status === "connected" });
    return session;
  }

  /**
   * Stores a new session. Returns false when the keychain did not take the key: the caller
   * may use it until IINA quits. The user name is then not stored either, so that the next
   * start does not pair it with an older key that may still be in the keychain.
   */
  save(sessionKey: string, userName: string): boolean {
    const saved = this.writeVerified(sessionKey);
    // Also drop a key whose migration failed, or the next start would bring it back.
    this.deps.prefs.set({ legacySessionKey: "", userName: saved ? userName : "", connected: true });
    return saved;
  }

  /**
   * Forgets the session. Returns false when the key may still be in the keychain; it is not
   * used again, because load() ignores a key without a user name.
   */
  clear(): boolean {
    const cleared = this.writeVerified(NO_SESSION);
    this.deps.prefs.set({ legacySessionKey: "", userName: "", connected: false });
    return cleared;
  }

  private find(): LoadedSession {
    const { prefs, keychain, log } = this.deps;
    const { legacySessionKey, userName } = prefs.get();
    if (legacySessionKey) {
      if (this.writeVerified(legacySessionKey)) {
        prefs.set({ legacySessionKey: "" });
        log.info("moved the session key from the plugin preferences to the Keychain");
      } else {
        log.warn("could not move the session key to the Keychain; will try again at the next start");
      }
      return { status: "connected", sessionKey: legacySessionKey, userName };
    }
    // Disconnected, or the last save failed. Not reading avoids a needless keychain prompt.
    if (!userName) return { status: "disconnected" };
    const value = keychain.read();
    if (!value || value === NO_SESSION) {
      log.error("could not read the session key from the Keychain");
      return { status: "unreadable", userName };
    }
    return { status: "connected", sessionKey: value, userName };
  }

  /** The result of a write alone cannot be trusted (see NO_SESSION), so read it back. */
  private writeVerified(value: string): boolean {
    const { keychain } = this.deps;
    return keychain.write(value) && keychain.read() === value;
  }
}
