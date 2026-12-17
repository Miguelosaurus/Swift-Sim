// @ts-check

import { PHASE4_AUTHORITY_MODES } from "./sqlitePhase4AuthorityRepository.js";

/**
 * Reads the product-global authority selector exactly once for each operation,
 * then calls exactly one backend. Backend failures are deliberately allowed to
 * propagate; there is no fallback, merge, or dual-write path.
 */
export class Phase4AuthorityRouter {
  #authorityRepository;

  /** @param {{ getState(): { mode: string } }} authorityRepository */
  constructor(authorityRepository) {
    if (!authorityRepository || typeof authorityRepository.getState !== "function") {
      throw new TypeError("Phase-4 authority router requires an authority repository.");
    }
    this.#authorityRepository = authorityRepository;
  }

  current() {
    return this.#authorityRepository.getState();
  }

  /** @template T @param {{ legacy: () => T, sqlite: () => T }} backends @returns {T} */
  read(backends) {
    return this.#route(backends);
  }

  /** @template T @param {{ legacy: () => T, sqlite: () => T }} backends @returns {T} */
  write(backends) {
    return this.#route(backends);
  }

  /** @template T @param {{ legacy: () => T, sqlite: () => T }} backends @returns {T} */
  #route(backends) {
    if (typeof backends?.legacy !== "function" || typeof backends?.sqlite !== "function") {
      throw new TypeError("Phase-4 authority routing requires legacy and SQLite backends.");
    }
    const state = this.#authorityRepository.getState();
    if (
      state.mode === PHASE4_AUTHORITY_MODES.legacy ||
      state.mode === PHASE4_AUTHORITY_MODES.preparing
    ) {
      return backends.legacy();
    }
    if (
      state.mode === PHASE4_AUTHORITY_MODES.sqliteRollback ||
      state.mode === PHASE4_AUTHORITY_MODES.rollbackPreparing ||
      state.mode === PHASE4_AUTHORITY_MODES.sqliteFinal
    ) {
      return backends.sqlite();
    }
    throw new Error(`Unsupported Phase-4 authority mode ${state.mode}.`);
  }
}

/**
 * Small method-level facade used by product stores. Methods are resolved lazily
 * so constructing an authority-routed facade never initializes or mutates the
 * inactive backend. Optional fixed properties are only for backend-identical,
 * non-durable layout metadata such as the legacy artifact/store path.
 *
 * @param {{
 *  router: Phase4AuthorityRouter,
 *  legacy: () => Record<string, unknown>,
 *  sqlite: () => Record<string, unknown>,
 *  properties?: Record<string, unknown>,
 * }} input
 */
export function createAuthorityRoutedFacade({ router, legacy, sqlite, properties = {} }) {
  /** @type {Record<string, unknown> | undefined} */
  let legacyInstance;
  /** @type {Record<string, unknown> | undefined} */
  let sqliteInstance;
  const loadLegacy = () => (legacyInstance ??= legacy());
  const loadSqlite = () => (sqliteInstance ??= sqlite());
  const target = Object.freeze({ ...properties });
  const phase4AuthorityState = () => router.current();
  /** @type {Map<string | symbol, (...args: unknown[]) => unknown>} */
  const methodCache = new Map();
  return new Proxy(target, {
    get(fixed, property) {
      if (Object.prototype.hasOwnProperty.call(fixed, property)) {
        return Reflect.get(fixed, property);
      }
      if (property === "phase4AuthorityState") return phase4AuthorityState;
      if (property === Symbol.toStringTag) return "Phase4AuthorityRoutedFacade";
      let routed = methodCache.get(property);
      if (!routed) {
        /** @param {...unknown} args */
        routed = (...args) =>
          router.read({
            legacy: () => callMethod(loadLegacy(), property, args),
            sqlite: () => callMethod(loadSqlite(), property, args),
          });
        methodCache.set(property, routed);
      }
      return routed;
    },
  });
}

/** @param {Record<string, unknown>} backend @param {string | symbol} property @param {unknown[]} args */
function callMethod(backend, property, args) {
  const method = Reflect.get(backend, property);
  if (typeof method !== "function") {
    throw new TypeError(`Selected Phase-4 backend does not implement ${String(property)}.`);
  }
  return method.apply(backend, args);
}
