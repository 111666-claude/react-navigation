import { expect, jest, test } from '@jest/globals';
import type { InitialState } from '@react-navigation/core';

import {
  getConfiguredRouteNames,
  getHomeState,
  INVALID_LINK,
  isStateRecoverable,
  migratePersistedState,
  resolveInitialState,
} from '../hydration';

const config = {
  initialRouteName: 'Home',
  screens: {
    Home: {
      screens: {
        Feed: 'feed',
        Details: 'details/:id',
      },
    },
    Profile: 'profile/:user',
  },
} as const;

test('getConfiguredRouteNames collects nested screen names', () => {
  expect([...getConfiguredRouteNames(config)].sort()).toEqual(
    ['Details', 'Feed', 'Home', 'Profile'].sort()
  );
  expect(getConfiguredRouteNames(undefined).size).toBe(0);
});

test('isStateRecoverable accepts states whose routes are all registered', () => {
  const names = getConfiguredRouteNames(config);

  expect(
    isStateRecoverable(
      {
        routes: [
          {
            name: 'Home',
            state: {
              index: 1,
              routes: [{ name: 'Feed' }, { name: 'Details' }],
            },
          },
        ],
      },
      names
    )
  ).toBe(true);
});

test('isStateRecoverable rejects states with unregistered routes', () => {
  const names = getConfiguredRouteNames(config);

  expect(isStateRecoverable({ routes: [{ name: 'Removed' }] }, names)).toBe(
    false
  );

  expect(
    isStateRecoverable(
      {
        routes: [
          {
            name: 'Home',
            state: { routes: [{ name: 'Feed' }, { name: 'Ghost' }] },
          },
        ],
      },
      names
    )
  ).toBe(false);
});

test('isStateRecoverable rejects structurally invalid states', () => {
  const names = getConfiguredRouteNames(config);

  expect(isStateRecoverable(undefined, names)).toBe(true);
  expect(isStateRecoverable({} as never, names)).toBe(false);
  expect(isStateRecoverable({ routes: [] }, names)).toBe(false);
  expect(isStateRecoverable({ routes: [{ name: 42 }] } as never, names)).toBe(
    false
  );
});

test('isStateRecoverable in link target mode ignores auxiliary routes', () => {
  const names = getConfiguredRouteNames(config);

  // `Profile` inside the nested navigator is a real screen but isn't
  // declared in the linking config; only the focused chain matters.
  expect(
    isStateRecoverable(
      {
        routes: [
          {
            name: 'Home',
            state: {
              index: 1,
              routes: [{ name: 'Profile' }, { name: 'Details' }],
            },
          },
        ],
      },
      names,
      { linkTargetOnly: true }
    )
  ).toBe(true);

  expect(
    isStateRecoverable(
      { routes: [{ name: 'Home', state: { routes: [{ name: 'Ghost' }] } }] },
      names,
      { linkTargetOnly: true }
    )
  ).toBe(false);
});

test('getHomeState resolves the home route with explicit precedence', () => {
  expect(getHomeState(config)).toEqual({ routes: [{ name: 'Home' }] });
  expect(getHomeState(config, 'Profile')).toEqual({
    routes: [{ name: 'Profile' }],
  });
  expect(
    getHomeState({ screens: { Feed: 'feed', Details: 'details' } })
  ).toEqual({ routes: [{ name: 'Feed' }] });
  expect(getHomeState(undefined)).toBeUndefined();
});

test('migratePersistedState treats bare legacy states as version 0', () => {
  const migrate = jest.fn<
    (state: InitialState, version: number) => InitialState
  >((state) => ({
    routes: [...state.routes, { name: 'Migrated' }],
  }));

  const result = migratePersistedState(
    { routes: [{ name: 'Home' }] },
    { version: 2, migrate }
  );

  expect(migrate).toHaveBeenCalledWith({ routes: [{ name: 'Home' }] }, 0);
  expect(result).toEqual({
    ok: true,
    state: { routes: [{ name: 'Home' }, { name: 'Migrated' }] },
  });
});

test('migratePersistedState migrates versioned envelopes', () => {
  const migrate = jest.fn<
    (state: InitialState, version: number) => InitialState
  >(
    (state) =>
      ({
        migrated: true,
        state,
      }) as unknown as InitialState
  );

  const result = migratePersistedState(
    { version: 1, state: { routes: [{ name: 'Old' }] } },
    { version: 2, migrate }
  );

  expect(migrate).toHaveBeenCalledWith({ routes: [{ name: 'Old' }] }, 1);
  expect(result.ok).toBe(true);
});

test('migratePersistedState rejects data from a newer client', () => {
  const migrate = jest.fn<
    (state: InitialState, version: number) => InitialState
  >((state) => state);

  const result = migratePersistedState(
    { version: 5, state: { routes: [] } },
    { version: 2, migrate }
  );

  expect(result).toMatchObject({ ok: false, reason: 'unsupported-version' });
  expect(migrate).not.toHaveBeenCalled();
});

test('migratePersistedState rejects throwing migrations', () => {
  const cause = new Error('cannot convert');

  const result = migratePersistedState(
    { version: 1, state: { routes: [] } },
    {
      version: 2,
      migrate: () => {
        throw cause;
      },
    }
  );

  expect(result).toEqual({
    ok: false,
    reason: 'migration-failed',
    cause,
  });
});

test('migratePersistedState rejects migrations that discard the state', () => {
  const result = migratePersistedState(
    { version: 1, state: { routes: [] } },
    { version: 2, migrate: () => undefined }
  );

  expect(result).toMatchObject({ ok: false, reason: 'migration-failed' });
});

test('migratePersistedState rejects malformed version values', () => {
  const result = migratePersistedState(
    { version: 'two', state: { routes: [] } } as never,
    { version: 2 }
  );

  expect(result).toMatchObject({
    ok: false,
    reason: 'unrecoverable-state',
  });
});

test('migratePersistedState accepts an envelope without an inner state', () => {
  const result = migratePersistedState(
    { version: 1, state: undefined } as never,
    { version: 2 }
  );

  expect(result).toEqual({ ok: true, state: undefined });
});

test('migratePersistedState skips the version gate without a configured version', () => {
  const migrate = jest.fn<
    (state: InitialState, version: number) => InitialState
  >((state) => state);

  const result = migratePersistedState(
    { version: 99, state: { routes: [] } },
    { migrate }
  );

  expect(result.ok).toBe(true);
  expect(migrate).toHaveBeenCalledWith({ routes: [] }, 99);
});

test('migratePersistedState still runs the migration at the current version', () => {
  const migrate = jest.fn<
    (state: InitialState, version: number) => InitialState
  >((state) => state);

  const result = migratePersistedState(
    { version: 2, state: { routes: [{ name: 'Home' }] } },
    { version: 2, migrate }
  );

  expect(result).toEqual({ ok: true, state: { routes: [{ name: 'Home' }] } });
  expect(migrate).toHaveBeenCalledWith({ routes: [{ name: 'Home' }] }, 2);
});

test('resolveInitialState prefers a recoverable link over persisted state', () => {
  const result = resolveInitialState({
    linkState: { routes: [{ name: 'Profile' }] },
    persistedState: { routes: [{ name: 'Home' }] },
    config,
  });

  expect(result).toEqual({
    state: { routes: [{ name: 'Profile' }] },
    source: 'link',
  });
});

test('resolveInitialState falls back to home for an invalid link', () => {
  const result = resolveInitialState({
    linkState: { routes: [{ name: 'Missing' }] },
    persistedState: undefined,
    config,
  });

  expect(result.source).toBe('fallback');
  expect(result.state).toEqual({ routes: [{ name: 'Home' }] });
  expect(result.failure?.reason).toBe('invalid-link');
});

test('resolveInitialState treats an unparseable URL as an invalid link', () => {
  const result = resolveInitialState({
    linkState: INVALID_LINK,
    persistedState: { routes: [{ name: 'Profile' }] },
    config,
  });

  expect(result.source).toBe('fallback');
  expect(result.state).toEqual({ routes: [{ name: 'Home' }] });
  expect(result.failure?.reason).toBe('invalid-link');
});

test('resolveInitialState uses the explicit fallback route for invalid links', () => {
  const result = resolveInitialState({
    linkState: { routes: [{ name: 'Missing' }] },
    persistedState: undefined,
    config,
    fallbackRouteName: 'Profile',
  });

  expect(result.state).toEqual({ routes: [{ name: 'Profile' }] });
});

test('resolveInitialState restores a migrated persisted state without a link', () => {
  const result = resolveInitialState({
    linkState: undefined,
    persistedState: { version: 1, state: { routes: [{ name: 'Home' }] } },
    config,
    persistor: {
      version: 2,
      migrate: (state) => state,
    },
  });

  expect(result).toEqual({
    state: { routes: [{ name: 'Home' }] },
    source: 'persisted',
  });
});

test('resolveInitialState degrades to home for unsupported persisted versions', () => {
  const result = resolveInitialState({
    linkState: undefined,
    persistedState: { version: 9, state: { routes: [{ name: 'Home' }] } },
    config,
    persistor: { version: 1 },
  });

  expect(result.source).toBe('fallback');
  expect(result.state).toEqual({ routes: [{ name: 'Home' }] });
  expect(result.failure?.reason).toBe('unsupported-version');
});

test('resolveInitialState degrades to home when persisted routes are unregistered', () => {
  const result = resolveInitialState({
    linkState: undefined,
    persistedState: { routes: [{ name: 'Removed' }] },
    config,
  });

  expect(result.source).toBe('fallback');
  expect(result.state).toEqual({ routes: [{ name: 'Home' }] });
  expect(result.failure?.reason).toBe('unrecoverable-state');
});

test('resolveInitialState skips config validation for custom parsers', () => {
  const result = resolveInitialState({
    linkState: { routes: [{ name: 'Whatever' }] },
    persistedState: undefined,
    config,
    usesCustomStateParser: true,
  });

  expect(result).toEqual({
    state: { routes: [{ name: 'Whatever' }] },
    source: 'link',
  });
});

test('resolveInitialState returns undefined when no candidate exists', () => {
  expect(
    resolveInitialState({
      linkState: undefined,
      persistedState: undefined,
      config,
    })
  ).toEqual({ state: undefined, source: 'fallback' });
});
