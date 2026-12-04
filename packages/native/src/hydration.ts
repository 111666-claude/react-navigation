import type {
  InitialState,
  NavigationState,
  PartialState,
  PathConfigMap,
} from '@react-navigation/core';

import type { PersistedNavigationState, Persistor } from './types';

/**
 * Reasons why a candidate initial state could not be safely hydrated.
 *
 * - `'invalid-link'`: The URL couldn't be parsed, or resolved to a state
 *   containing screens not present in the current navigation configuration.
 * - `'unsupported-version'`: The persisted state was stored by a newer
 *   version of the app and cannot be migrated.
 * - `'migration-failed'`: A configured migration hook threw or discarded the
 *   state because it couldn't be converted safely.
 * - `'unrecoverable-state'`: The state is structurally invalid (e.g. missing
 *   routes) or references unregistered screens.
 */
export type HydrationFailureReason =
  | 'invalid-link'
  | 'unsupported-version'
  | 'migration-failed'
  | 'unrecoverable-state';

export type HydrationSource = 'link' | 'persisted' | 'fallback';

export type HydrationResult = {
  /**
   * The state that should be handed to the navigation tree in a single
   * hydration pass. Always a complete, recoverable partial state or
   * `undefined` (in which case the tree initializes from its own defaults).
   */
  state: InitialState | undefined;
  /**
   * Where the hydrated state came from. `'fallback'` means an explicit
   * degradation happened and the home state is being used instead.
   */
  source: HydrationSource;
  /**
   * Present when the candidate state couldn't be used as-is, so that the
   * container can surface a deterministic degradation instead of committing
   * a partially valid state.
   */
  failure?:
    | {
        reason: HydrationFailureReason;
        cause?: unknown;
      }
    | undefined;
};

type LinkingConfigLike =
  | {
      initialRouteName?: string | undefined;
      screens: PathConfigMap<object>;
    }
  | undefined;

type RecoverableRoute = {
  name: unknown;
  state?: RecoverableState | undefined;
};

type RecoverableState = {
  routes?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Collect every screen name registered in a linking configuration,
 * recursively including screens declared inside nested navigators.
 */
export const getConfiguredRouteNames = (
  config: LinkingConfigLike
): Set<string> => {
  const names = new Set<string>();

  const visit = (screens: PathConfigMap<object> | undefined) => {
    if (screens == null) {
      return;
    }

    for (const [name, entry] of Object.entries(screens)) {
      names.add(name);

      if (typeof entry === 'object' && entry !== null && 'screens' in entry) {
        visit((entry as { screens?: PathConfigMap<object> }).screens);
      }
    }
  };

  visit(config?.screens);

  return names;
};

/**
 * Determine whether every route referenced by a candidate state is
 * registered in the current navigation configuration.
 *
 * The routers themselves can rehydrate a stale state and drop unknown
 * routes, but doing so silently produces a partially restored navigation
 * tree. Validating up-front lets the container reject the whole candidate
 * and fall back to a deterministic home state instead.
 *
 * When `linkTargetOnly` is set, only the chain of focused routes has to be
 * known. A link describes where the user is going; auxiliary routes in each
 * navigator (e.g. initial routes not declared in the linking config) are
 * rehydrated by the routers and don't need to appear in the config.
 */
export const isStateRecoverable = (
  state: PartialState<NavigationState> | NavigationState | undefined,
  knownRouteNames: Set<string>,
  options: { linkTargetOnly?: boolean } = {}
): boolean => {
  if (state == null) {
    // No state is always recoverable: the navigators initialize themselves.
    return true;
  }

  if (!isRecord(state) || !Array.isArray(state.routes)) {
    return false;
  }

  if (state.routes.length === 0) {
    return false;
  }

  const routes = state.routes as RecoverableRoute[];

  if (options.linkTargetOnly) {
    const index =
      typeof state.index === 'number' && state.index >= 0
        ? Math.min(state.index, routes.length - 1)
        : routes.length - 1;

    const focusedRoute = routes[index];

    if (
      focusedRoute == null ||
      typeof focusedRoute.name !== 'string' ||
      !knownRouteNames.has(focusedRoute.name)
    ) {
      return false;
    }

    if (focusedRoute.state !== undefined) {
      return isStateRecoverable(
        focusedRoute.state as PartialState<NavigationState>,
        knownRouteNames,
        options
      );
    }

    return true;
  }

  return routes.every((route) => {
    if (route == null || typeof route.name !== 'string') {
      return false;
    }

    if (!knownRouteNames.has(route.name)) {
      return false;
    }

    if (route.state !== undefined) {
      return isStateRecoverable(
        route.state as PartialState<NavigationState>,
        knownRouteNames
      );
    }

    return true;
  });
};

/**
 * Build the explicit home state used when no candidate can be recovered.
 *
 * The home route is resolved in this order:
 * 1. An explicitly provided `fallbackRouteName`, always trusted.
 * 2. `initialRouteName` from the linking config, when registered.
 * 3. The first screen declared in the linking config.
 * 4. `undefined`, letting the navigation tree pick its own initial route.
 */
export const getHomeState = (
  config: LinkingConfigLike,
  fallbackRouteName?: string | undefined
): InitialState | undefined => {
  const knownRouteNames = getConfiguredRouteNames(config);

  const candidate =
    fallbackRouteName ??
    (config?.initialRouteName && knownRouteNames.has(config.initialRouteName)
      ? config.initialRouteName
      : undefined) ??
    knownRouteNames.values().next().value;

  if (candidate == null) {
    return undefined;
  }

  return {
    routes: [{ name: candidate }],
  };
};

/**
 * Sentinel returned when an initial URL exists but cannot be parsed into a
 * navigation state. It lets the container distinguish an invalid deep link
 * (which must fall back to the home route) from the absence of a URL.
 */
export const INVALID_LINK: unique symbol = Symbol('invalid-link');

type PersistedEnvelope = {
  version?: unknown;
  state?: unknown;
};

/**
 * Resolve a restored, persisted navigation state against the configured
 * persistor version and migration hook.
 *
 * Supported on-disk shapes:
 * - A bare navigation state (legacy data written before versioning existed).
 *   Treated as version `0` and fed through `migrate` when one is provided.
 * - An envelope of `{ version, state }`, written by apps that version their
 *   persistence key or payload.
 *
 * Data from a newer app version, or a migration that throws/returns
 * `undefined`, is rejected with a typed failure rather than partially
 * migrated, so old and new clients can coexist on the same storage backend.
 */
export const migratePersistedState = (
  restored: InitialState | PersistedNavigationState | undefined,
  persistor: Pick<Persistor, 'version' | 'migrate'> | undefined
):
  | { ok: true; state: InitialState | undefined }
  | { ok: false; reason: HydrationFailureReason; cause?: unknown } => {
  if (restored == null) {
    return { ok: true, state: undefined };
  }

  let fromVersion: number | undefined;
  let state: unknown;

  if (
    isRecord(restored) &&
    'version' in restored &&
    ('state' in restored || 'routes' in restored === false)
  ) {
    const envelope = restored as PersistedEnvelope;

    if (
      envelope.version != null &&
      (typeof envelope.version !== 'number' ||
        !Number.isFinite(envelope.version) ||
        !Number.isInteger(envelope.version))
    ) {
      return {
        ok: false,
        reason: 'unrecoverable-state',
        cause: new Error(
          `Invalid persisted state version '${String(envelope.version)}'. Expected an integer.`
        ),
      };
    }

    fromVersion =
      envelope.version == null ? undefined : (envelope.version as number);
    state = envelope.state;
  } else {
    // Legacy bare state, written by a client without versioning.
    fromVersion = 0;
    state = restored;
  }

  const currentVersion = persistor?.version;

  if (
    currentVersion !== undefined &&
    fromVersion !== undefined &&
    fromVersion > currentVersion
  ) {
    return {
      ok: false,
      reason: 'unsupported-version',
      cause: new Error(
        `Persisted navigation state is from a newer version (${String(fromVersion)} > ${String(currentVersion)}).`
      ),
    };
  }

  if (persistor?.migrate != null && state != null) {
    try {
      const migrated = persistor.migrate(
        state as InitialState,
        fromVersion ?? 0
      );

      if (migrated == null) {
        return {
          ok: false,
          reason: 'migration-failed',
          cause: new Error(
            `Migration from version ${String(fromVersion ?? 0)} discarded the state.`
          ),
        };
      }

      state = migrated;
    } catch (cause) {
      return { ok: false, reason: 'migration-failed', cause };
    }
  }

  return { ok: true, state: state as InitialState | undefined };
};

type ResolveInitialStateOptions = {
  /**
   * State parsed from the initial URL / deep link, if any.
   * `INVALID_LINK` marks a URL that was present but couldn't be parsed.
   */
  linkState: PartialState<NavigationState> | typeof INVALID_LINK | undefined;
  /** State restored from the persistor, already parsed but not migrated. */
  persistedState: InitialState | PersistedNavigationState | undefined;
  /** Linking path config, used for recoverability validation and home fallback. */
  config: LinkingConfigLike;
  /** Persistor version/migration hooks. */
  persistor?: Pick<Persistor, 'version' | 'migrate'> | undefined;
  /**
   * Explicit home screen to reset to when no candidate is recoverable.
   * Falls back to the config's `initialRouteName` or first screen.
   */
  fallbackRouteName?: string | undefined;
  /**
   * Whether the link state was produced by a user-provided
   * `getStateFromPath`. Custom parsers own their own route-name contract,
   * so config-based validation is skipped and the routers' rehydration
   * handles any unknown routes.
   */
  usesCustomStateParser?: boolean | undefined;
};

/**
 * Resolve the single state object used for the container's one-shot
 * hydration.
 *
 * Precedence and guarantees:
 * - A recoverable deep-link state always wins (cold start with a URL).
 * - Otherwise a migrated, recoverable persisted state is restored (warm/cold
 *   start without a URL).
 * - Any invalid candidate causes an explicit fallback to the home state,
 *   never a partially hydrated tree.
 */
export const resolveInitialState = ({
  linkState,
  persistedState,
  config,
  persistor,
  fallbackRouteName,
  usesCustomStateParser = false,
}: ResolveInitialStateOptions): HydrationResult => {
  const knownRouteNames = getConfiguredRouteNames(config);
  const homeState = getHomeState(config, fallbackRouteName);

  if (linkState === INVALID_LINK) {
    return {
      state: homeState,
      source: 'fallback',
      failure: { reason: 'invalid-link' },
    };
  }

  if (linkState !== undefined) {
    if (
      usesCustomStateParser ||
      knownRouteNames.size === 0 ||
      isStateRecoverable(linkState, knownRouteNames, {
        linkTargetOnly: true,
      })
    ) {
      return { state: linkState, source: 'link' };
    }

    return {
      state: homeState,
      source: 'fallback',
      failure: { reason: 'invalid-link' },
    };
  }

  if (persistedState !== undefined) {
    const migration = migratePersistedState(persistedState, persistor);

    if (!migration.ok) {
      return {
        state: homeState,
        source: 'fallback',
        failure: { reason: migration.reason, cause: migration.cause },
      };
    }

    if (migration.state === undefined) {
      return { state: undefined, source: 'persisted' };
    }

    if (
      knownRouteNames.size === 0 ||
      isStateRecoverable(migration.state, knownRouteNames)
    ) {
      return { state: migration.state, source: 'persisted' };
    }

    return {
      state: homeState,
      source: 'fallback',
      failure: { reason: 'unrecoverable-state' },
    };
  }

  return { state: undefined, source: 'fallback' };
};
