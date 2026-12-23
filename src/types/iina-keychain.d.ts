// iina-plugin-definition misspells these as keyChainWrite / keyChainRead; IINA exports
// the names below (JavascriptAPIUtils.swift, 1.4.0 and later).
declare namespace IINA {
  export namespace API {
    export interface Utils {
      /** Returns true even when IINA kept the old value (empty password): read it back. */
      keychainWrite(service: string, name: string, password: string): boolean;
      /** false on any failure: no such item, access denied, keychain locked... */
      keychainRead(service: string, name: string): string | false;
    }
  }
}
