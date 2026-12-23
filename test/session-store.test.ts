import assert from "node:assert/strict";
import { test } from "vitest";
import { NO_SESSION, type SessionPrefs, SessionStore } from "../src/global/session-store.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const OLD_KEY = "fedcba9876543210fedcba9876543210";

/** How the fake keychain misbehaves. "keeps-old": write reports success but changes nothing. */
type Fault = "none" | "write-fails" | "keeps-old" | "denied";

const setup = (init: { item?: string; prefs?: Partial<SessionPrefs>; fault?: Fault } = {}) => {
  const s = {
    item: init.item ?? null,
    fault: init.fault ?? ("none" as Fault),
    prefs: { legacySessionKey: "", userName: "", connected: false, ...init.prefs } as SessionPrefs,
    reads: 0,
    logs: [] as string[],
  };
  const log = (m: string) => {
    s.logs.push(m);
  };
  const store = new SessionStore({
    keychain: {
      read: () => {
        s.reads++;
        return s.fault === "denied" ? false : (s.item ?? false);
      },
      write: (v) => {
        if (s.fault === "write-fails" || s.fault === "denied") return false;
        // Like IINA: updating an item to "" reports success and keeps the old value.
        if (s.fault === "none" && !(v === "" && s.item !== null)) s.item = v;
        return true;
      },
    },
    prefs: {
      get: () => s.prefs,
      set: (v) => {
        Object.assign(s.prefs, v);
      },
    },
    log: { info: log, warn: log, error: log },
  });
  return { s, store };
};

const FAILURES: Fault[] = ["write-fails", "keeps-old", "denied"];

// ---- migration ----

test("migration moves the key to the keychain and empties the preference", () => {
  const { s, store } = setup({ prefs: { legacySessionKey: KEY, userName: "user" } });
  assert.deepEqual(store.load(), { status: "connected", sessionKey: KEY, userName: "user" });
  assert.equal(s.item, KEY);
  assert.deepEqual(s.prefs, { legacySessionKey: "", userName: "user", connected: true });
  assert.deepEqual(store.load(), { status: "connected", sessionKey: KEY, userName: "user" });
});

test.each(FAILURES)("a failed migration (%s) keeps the old preference and works with it", (fault) => {
  const { s, store } = setup({ item: OLD_KEY, prefs: { legacySessionKey: KEY, userName: "user" }, fault });
  assert.deepEqual(store.load(), { status: "connected", sessionKey: KEY, userName: "user" });
  assert.deepEqual(s.prefs, { legacySessionKey: KEY, userName: "user", connected: true });

  s.fault = "none"; // next start
  store.load();
  assert.equal(s.item, KEY);
  assert.equal(s.prefs.legacySessionKey, "");
});

// ---- load ----

test("load: connected", () => {
  const { s, store } = setup({ item: KEY, prefs: { userName: "user" } });
  assert.deepEqual(store.load(), { status: "connected", sessionKey: KEY, userName: "user" });
  assert.equal(s.prefs.connected, true);
});

test("load: never connected; does not touch the keychain", () => {
  const { s, store } = setup({ prefs: { connected: true } });
  assert.deepEqual(store.load(), { status: "disconnected" });
  assert.equal(s.prefs.connected, false);
  assert.equal(s.reads, 0);
});

test("load: unreadable keeps the user name, and a later load can succeed", () => {
  const { s, store } = setup({ item: KEY, prefs: { userName: "user", connected: true }, fault: "denied" });
  assert.deepEqual(store.load(), { status: "unreadable", userName: "user" });
  assert.deepEqual(s.prefs, { legacySessionKey: "", userName: "user", connected: false });
  s.fault = "none";
  assert.equal(store.load().status, "connected");
  assert.equal(s.prefs.connected, true);
});

test.each(["", NO_SESSION])("load: %j is not a session key", (item) => {
  const { store } = setup({ item, prefs: { userName: "user" } });
  assert.deepEqual(store.load(), { status: "unreadable", userName: "user" });
});

// ---- save ----

test("save replaces the previous session", () => {
  const { s, store } = setup({ item: NO_SESSION });
  assert.equal(store.save(KEY, "user"), true);
  assert.equal(s.item, KEY);
  assert.deepEqual(s.prefs, { legacySessionKey: "", userName: "user", connected: true });
});

test.each(FAILURES)("a failed save (%s) is reported and never pairs the new user with an old key", (fault) => {
  const { s, store } = setup({ item: OLD_KEY, prefs: { userName: "old user" }, fault });
  assert.equal(store.save(KEY, "new user"), false);
  // Not written to the preferences instead; sending works until IINA quits.
  assert.deepEqual(s.prefs, { legacySessionKey: "", userName: "", connected: true });
  s.fault = "none"; // next start
  assert.deepEqual(store.load(), { status: "disconnected" });
});

// ---- clear ----

test("clear overwrites the key and stays disconnected", () => {
  const { s, store } = setup({ item: KEY, prefs: { userName: "user", connected: true } });
  assert.equal(store.clear(), true);
  assert.equal(s.item, NO_SESSION);
  assert.deepEqual(s.prefs, { legacySessionKey: "", userName: "", connected: false });
  assert.deepEqual(store.load(), { status: "disconnected" });
});

test.each(FAILURES)("a failed clear (%s) is reported and still stays disconnected", (fault) => {
  const { s, store } = setup({ item: KEY, prefs: { userName: "user", connected: true }, fault });
  assert.equal(store.clear(), false);
  s.fault = "none"; // next start
  assert.deepEqual(store.load(), { status: "disconnected" });
});

test("save and clear drop a key whose migration failed", () => {
  for (const op of ["save", "clear"] as const) {
    const { s, store } = setup({ prefs: { legacySessionKey: OLD_KEY, userName: "user" }, fault: "write-fails" });
    store.load();
    s.fault = "none";
    if (op === "save") store.save(KEY, "user");
    else store.clear();
    assert.equal(s.prefs.legacySessionKey, "", op);
    const next = store.load();
    assert.equal(next.status === "connected" ? next.sessionKey : null, op === "save" ? KEY : null, op);
  }
});

// ---- logging ----

test("session keys are never logged", () => {
  for (const fault of ["none", ...FAILURES] as Fault[]) {
    const { s, store } = setup({ item: OLD_KEY, prefs: { legacySessionKey: KEY, userName: "user" }, fault });
    store.load();
    store.save(KEY, "user");
    store.load();
    store.clear();
    s.prefs.userName = "user";
    store.load();
    assert.ok(s.logs.length > 0, fault);
    for (const line of s.logs) {
      for (const key of [KEY, OLD_KEY]) assert.ok(!line.includes(key.slice(0, 6)), `${fault}: ${line}`);
    }
  }
});
