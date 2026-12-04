import {
  BaseNavigationContainer,
  getActionFromState,
  getPathFromState,
  getStateFromPath,
  type InitialState,
  type NavigationContainerProps,
  type NavigationContainerRef,
  type NavigationState,
  type PartialState,
  type RootParamList,
  ThemeProvider,
  validatePathConfig,
} from '@react-navigation/core';
import * as React from 'react';
import warnOnce from 'warn-once';

import { checkSerializable } from './checkSerializable';
import { DEFAULT_DIRECTION, IS_NATIVE } from './constants';
import { getStateBreadcrumb } from './getStateBreadcrumb';
import { type HydrationFailureReason, resolveInitialState } from './hydration';
import { LinkingContext } from './LinkingContext';
import { LocaleDirContext } from './LocaleDirContext';
import { LightTheme } from './theming/LightTheme';
import type {
  DocumentTitleOptions,
  LinkingOptions,
  LocaleDirection,
  PersistedNavigationState,
  Persistor,
} from './types';
import { useBackButton } from './useBackButton';
import { useDocumentTitle } from './useDocumentTitle';
import { useLinking } from './useLinking';
import { type Thenable, useThenable } from './useThenable';

declare global {
  var REACT_NAVIGATION_DEVTOOLS: WeakMap<
    object,
    {
      readonly linking: LinkingOptions<any>;
      readonly listeners: Set<
        (data: {
          type: 'link';
          url: string;
          state: PartialState<NavigationState> | undefined;
        }) => void
      >;
    }
  >;
}

globalThis.REACT_NAVIGATION_DEVTOOLS = new WeakMap();

type Props<ParamList extends {}> = NavigationContainerProps & {
  /**
   * Initial state object for the navigation tree.
   *
   * If this is provided:
   * - Deep link or URLs won't be handled on the initial render.
   * - Persisted state won't be restored.
   */
  initialState?: NavigationContainerProps['initialState'];
  /**
   * Text direction of the components.
   * Defaults to `I18nManager.getConstants().isRTL ? 'rtl' : 'ltr'` on native and `'ltr'` on Web.
   */
  direction?: LocaleDirection | undefined;
  /**
   * Options for deep linking.
   *
   * Deep link handling is enabled when this prop is provided,
   * unless `linking.enabled` is `false`.
   */
  linking?: LinkingOptions<ParamList> | undefined;
  /**
   * Persistor object to persist and restore navigation state.
   *
   * State is not restored if a deep link is handled on the initial render
   * Not supported on web when linking is enabled.
   *
   * Example:
   *
   * ```ts
   * const persistor = {
   *   async persist(state) {
   *     if (state == null) {
   *       await AsyncStorage.removeItem('state-key-v1');
   *     } else {
   *       await AsyncStorage.setItem('state-key-v1', state);
   *     }
   *   },
   *   async restore() {
   *     const state = await AsyncStorage.getItem('state-key-v1');
   *
   *     return state ?? undefined;
   *   },
   * };
   *
   * <NavigationContainer persistor={persistor}>...</NavigationContainer>
   * ```
   */
  persistor?: Persistor | undefined;
  /**
   * Fallback element to render until initial state is resolved.
   * Used when deep link or persisted state is being restored asynchronously.
   *
   * Defaults to `null`.
   */
  fallback?: React.ReactElement | null | undefined;
  /**
   * Screen name to reset to when the initial deep link or persisted state
   * cannot be safely recovered.
   *
   * By default the container falls back to the linking config's
   * `initialRouteName`, or the first screen declared in the config.
   * The fallback is applied as a complete state, never as a partial merge.
   */
  fallbackRouteName?: string | undefined;
  /**
   * Callback invoked when the initial deep link or persisted state is
   * rejected during hydration and the container degrades to the fallback
   * route instead.
   *
   * Receives the reason (`'invalid-link'`, `'unsupported-version'`,
   * `'migration-failed'` or `'unrecoverable-state'`) and, when available,
   * the underlying error.
   */
  onHydrationFailure?:
    | ((reason: HydrationFailureReason, cause?: unknown) => void)
    | undefined;
  /**
   * Options to configure the document title on Web.
   *
   * Updating document title is handled by default,
   * unless `documentTitle.enabled` is `false`.
   */
  documentTitle?: DocumentTitleOptions | undefined;
  /**
   * Ref object which refers to the navigation object containing helper methods.
   */
  ref?: React.Ref<NavigationContainerRef<ParamList>> | undefined;
};

const RESTORE_STATE_ERROR =
  'Failed to restore navigation state. The state will be initialized based on the navigation tree.';

const PARSE_STATE_ERROR =
  'Failed to parse the restored navigation state. The state will be initialized based on the navigation tree.';

const PERSIST_STATE_ERROR = 'Failed to persist the navigation state.';

const STRINGIFY_STATE_ERROR =
  'Failed to stringify the navigation state. The state will not be persisted.';

const HYDRATION_FAILURE_MESSAGES: Record<HydrationFailureReason, string> = {
  'invalid-link':
    'Failed to handle the initial link. The URL is invalid or points to screens not registered in the current navigation configuration. Falling back to the initial route.',
  'unsupported-version':
    'The persisted navigation state was written by a newer version of the app and cannot be migrated. Falling back to the initial route.',
  'migration-failed':
    'Failed to migrate the persisted navigation state. Falling back to the initial route.',
  'unrecoverable-state':
    'The restored navigation state references screens not registered in the current navigation configuration. Falling back to the initial route.',
};

/**
 * Container component that manages the navigation state.
 *
 * This should be rendered at the root wrapping the whole app.
 */
export function NavigationContainer<ParamList extends {} = RootParamList>({
  direction = DEFAULT_DIRECTION,
  theme = LightTheme,
  linking,
  persistor,
  fallback = null,
  fallbackRouteName,
  onHydrationFailure,
  documentTitle,
  onStateChange,
  ref,
  ...rest
}: Props<ParamList>) {
  const refContainer = React.useRef<NavigationContainerRef<ParamList>>(null);

  useBackButton(refContainer);
  useDocumentTitle(refContainer, documentTitle);

  const linkingConfig = React.useMemo(() => {
    if (linking == null) {
      return {
        options: {
          enabled: false,
          config: undefined,
        },
      };
    }

    if (linking?.config) {
      validatePathConfig(linking.config);
    }

    return {
      options: {
        ...linking,
        enabled: linking.enabled !== false,
        prefixes: linking.prefixes ?? ['*'],
        getStateFromPath: linking?.getStateFromPath ?? getStateFromPath,
        getPathFromState: linking?.getPathFromState ?? getPathFromState,
        getActionFromState: linking?.getActionFromState ?? getActionFromState,
      },
    };
  }, [linking]);

  const { getInitialState } = useLinking(refContainer, linkingConfig.options);

  // Add additional linking related info to the ref
  // This will be used by the devtools
  React.useEffect(() => {
    if (refContainer.current) {
      const previous = REACT_NAVIGATION_DEVTOOLS.get(refContainer.current);
      const listeners = previous?.listeners ?? new Set();

      REACT_NAVIGATION_DEVTOOLS.set(refContainer.current, {
        get linking() {
          return linkingConfig.options;
        },
        get listeners() {
          return listeners;
        },
      });
    }
  });

  const [isLinkStateResolved, initialStateFromLink] = useThenable(() => {
    if (rest.initialState != null || !linkingConfig.options.enabled) {
      return undefined;
    }

    return getInitialState();
  });

  const isPersistenceSupported = IS_NATIVE || !linkingConfig.options.enabled;

  const [isPersistedStateResolved, restoredStateFromPersistor] = useThenable(
    ():
      | InitialState
      | PersistedNavigationState
      | undefined
      | Thenable<InitialState | PersistedNavigationState | undefined> => {
      if (
        isPersistenceSupported === false ||
        rest.initialState != null ||
        persistor == null
      ) {
        return undefined;
      }

      const parse = (
        serializedState: string | undefined
      ): InitialState | PersistedNavigationState | undefined => {
        if (serializedState == null) {
          return undefined;
        }

        try {
          return persistor.parse
            ? persistor.parse(serializedState)
            : (JSON.parse(serializedState) as InitialState);
        } catch (e) {
          console.error(PARSE_STATE_ERROR, e);

          return undefined;
        }
      };

      try {
        const result = persistor.restore();

        return result != null && typeof result === 'object' && 'then' in result
          ? result.then(parse, (e) => {
              console.error(RESTORE_STATE_ERROR, e);

              return undefined;
            })
          : parse(result);
      } catch (e) {
        console.error(RESTORE_STATE_ERROR, e);

        return undefined;
      }
    }
  );

  // Both sources are parsed first, and only combined into a single state
  // after migration and recoverability validation succeed.
  // The container therefore never commits a partially hydrated tree.
  const hydration = React.useMemo(() => {
    if (
      rest.initialState != null ||
      !isLinkStateResolved ||
      !isPersistedStateResolved
    ) {
      return undefined;
    }

    return resolveInitialState({
      linkState: initialStateFromLink,
      persistedState: restoredStateFromPersistor,
      config: linkingConfig.options.config,
      persistor:
        persistor == null
          ? undefined
          : {
              ...(persistor.version !== undefined
                ? { version: persistor.version }
                : null),
              ...(persistor.migrate !== undefined
                ? { migrate: persistor.migrate }
                : null),
            },
      fallbackRouteName,
      usesCustomStateParser: linking?.getStateFromPath != null,
    });
  }, [
    rest.initialState,
    isLinkStateResolved,
    isPersistedStateResolved,
    initialStateFromLink,
    restoredStateFromPersistor,
    linkingConfig.options.config,
    linking?.getStateFromPath,
    persistor,
    fallbackRouteName,
  ]);

  const onHydrationFailureRef = React.useRef(onHydrationFailure);

  React.useEffect(() => {
    onHydrationFailureRef.current = onHydrationFailure;
  });

  React.useEffect(() => {
    if (hydration?.failure == null) {
      return;
    }

    const { reason, cause } = hydration.failure;

    console.error(HYDRATION_FAILURE_MESSAGES[reason], cause);

    onHydrationFailureRef.current?.(reason, cause);
  }, [hydration]);

  const onPersistState = (state: Readonly<NavigationState> | undefined) => {
    if (persistor == null) {
      return;
    }

    let serializedState: string | undefined;

    try {
      serializedState = persistor.stringify
        ? persistor.stringify(state)
        : JSON.stringify(state);
    } catch (e) {
      console.error(STRINGIFY_STATE_ERROR, e);

      return;
    }

    try {
      const value = persistor.persist(serializedState);

      if (value != null && typeof value === 'object' && 'then' in value) {
        // eslint-disable-next-line promise/catch-or-return
        value.then(undefined, (e) => {
          console.error(PERSIST_STATE_ERROR, e);
        });
      }
    } catch (e) {
      console.error(PERSIST_STATE_ERROR, e);
    }
  };

  const onSerializableCheck = (
    state: Readonly<NavigationState> | undefined
  ) => {
    if (process.env.NODE_ENV !== 'production' && state != null) {
      const result = checkSerializable(state);

      if (!result.serializable) {
        const breadcrumb = getStateBreadcrumb(state, result.location);

        const message = `Non-serializable values were found in the navigation state. Check:\n\n${breadcrumb} (${result.reason})\n\nThis can break usage such as persisting and restoring state. This might happen if you passed non-serializable values such as function, class instances etc. in params. If you need to use components with callbacks in your options, you can use 'navigation.setOptions' instead. See https://reactnavigation.org/docs/troubleshooting#i-get-the-warning-non-serializable-values-were-found-in-the-navigation-state for more details.`;

        warnOnce(true, message);
      }
    }
  };

  // FIXME
  // @ts-expect-error not sure why this is not working
  React.useImperativeHandle(ref, () => refContainer.current);

  const isStateReady =
    rest.initialState != null ||
    (isLinkStateResolved && isPersistedStateResolved && hydration != null);

  if (!isStateReady) {
    return (
      <LocaleDirContext.Provider value={direction}>
        <ThemeProvider value={theme}>{fallback}</ThemeProvider>
      </LocaleDirContext.Provider>
    );
  }

  return (
    <LocaleDirContext.Provider value={direction}>
      <LinkingContext.Provider value={linkingConfig}>
        <BaseNavigationContainer
          {...rest}
          theme={theme}
          initialState={rest.initialState ?? hydration?.state}
          onStateChange={(state) => {
            onStateChange?.(state);
            onPersistState(state);
            onSerializableCheck(state);
          }}
          ref={refContainer}
        />
      </LinkingContext.Provider>
    </LocaleDirContext.Provider>
  );
}
