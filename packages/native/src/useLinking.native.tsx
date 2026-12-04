import {
  getActionFromState as getActionFromStateDefault,
  getStateFromPath as getStateFromPathDefault,
  type NavigationContainerRef,
  type NavigationState,
  type ParamListBase,
  type PartialState,
  useNavigationIndependentTree,
} from '@react-navigation/core';
import * as React from 'react';
import { Linking, Platform } from 'react-native';

import { getStateFromHref } from './getStateFromHref';
import { getHomeState, INVALID_LINK, isStateRecoverable } from './hydration';
import type { LinkingOptions } from './types';
import type { Thenable } from './useThenable';

const linkingHandlers = new Set<symbol>();

export function useLinking<ParamList extends ParamListBase>(
  ref: React.RefObject<NavigationContainerRef<ParamList> | null>,
  {
    enabled = true,
    prefixes = ['*'],
    filter,
    config,
    getInitialURL = () =>
      Promise.race([
        Linking.getInitialURL(),
        new Promise<undefined>((resolve) => {
          // Timeout in 150ms if `getInitialState` doesn't resolve
          // Workaround for https://github.com/facebook/react-native/issues/25675
          setTimeout(resolve, 150);
        }),
      ]),
    subscribe = (listener) => {
      const callback = ({ url }: { url: string }) => listener(url);

      const subscription = Linking.addEventListener('url', callback);

      return () => {
        subscription.remove();
      };
    },
    getStateFromPath = getStateFromPathDefault,
    getActionFromState = getActionFromStateDefault,
  }: LinkingOptions<ParamListBase>
) {
  const independent = useNavigationIndependentTree();

  React.useEffect(() => {
    if (process.env.NODE_ENV === 'production') {
      return undefined;
    }

    if (independent) {
      return undefined;
    }

    const handler = Symbol();

    if (enabled !== false) {
      linkingHandlers.add(handler);
    }

    // In some cases, the effect cleanup may get called out of order
    // This may result in multiple linking handlers being registered
    // For example, when changing the wallpaper on Android
    // Showing the error in a delay avoids false positives
    const timer = setTimeout(() => {
      if (
        enabled !== false &&
        linkingHandlers.size &&
        !(linkingHandlers.size === 1 && linkingHandlers.has(handler))
      ) {
        console.error(
          [
            'Looks like you have configured linking in multiple places. This is likely an error since deep links should only be handled in one place to avoid conflicts. Make sure that:',
            "- You don't have multiple NavigationContainers in the app each with 'linking' enabled",
            '- Only a single instance of the root component is rendered',
            Platform.OS === 'android'
              ? "- You have set 'android:launchMode=singleTask' in the '<activity />' section of the 'AndroidManifest.xml' file to avoid launching multiple instances"
              : '',
          ]
            .join('\n')
            .trim()
        );
      }
    }, 1000);

    return () => {
      clearTimeout(timer);
      linkingHandlers.delete(handler);
    };
  }, [enabled, independent]);

  // We store these options in ref to avoid re-creating getInitialState and re-subscribing listeners
  // This lets user avoid wrapping the items in `React.useCallback` or `React.useMemo`
  // Not re-creating `getInitialState` is important coz it makes it easier for the user to use in an effect
  const enabledRef = React.useRef(enabled);
  const prefixesRef = React.useRef(prefixes);
  const filterRef = React.useRef(filter);
  const configRef = React.useRef(config);
  const getInitialURLRef = React.useRef(getInitialURL);
  const getStateFromPathRef = React.useRef(getStateFromPath);
  const getActionFromStateRef = React.useRef(getActionFromState);

  React.useEffect(() => {
    enabledRef.current = enabled;
    prefixesRef.current = prefixes;
    filterRef.current = filter;
    configRef.current = config;
    getInitialURLRef.current = getInitialURL;
    getStateFromPathRef.current = getStateFromPath;
    getActionFromStateRef.current = getActionFromState;
  });

  const getStateFromURL = React.useCallback(
    (url: string | null | undefined, previous: NavigationState | undefined) => {
      if (!url) {
        return undefined;
      }

      try {
        const state = getStateFromHref(
          url,
          {
            prefixes: prefixesRef.current,
            filter: filterRef.current,
            config: configRef.current,
            getStateFromPath: getStateFromPathRef.current,
          },
          previous
        );

        // A URL that belongs to the app but resolves to no navigation state
        // is an invalid link, distinct from the absence of a URL.
        return state ?? INVALID_LINK;
      } catch (e) {
        // The URL was filtered out, didn't match any prefix, or is otherwise
        // not meant for this app. Preserve the previous behavior of ignoring
        // it rather than resetting the navigation tree.
        return undefined;
      }
    },
    []
  );

  const lastHandledURLRef = React.useRef<string | undefined>(undefined);

  const getInitialState = React.useCallback(() => {
    let state: PartialState<NavigationState> | typeof INVALID_LINK | undefined;

    if (enabledRef.current) {
      const url = getInitialURLRef.current();

      if (url != null && typeof url !== 'string') {
        return url.then((resolvedURL) => {
          const nextState = getStateFromURL(resolvedURL, undefined);

          if (resolvedURL != null) {
            // Remember the cold-start URL so a re-delivery of the same
            // link (e.g. on resume) doesn't dispatch it again.
            lastHandledURLRef.current = resolvedURL;
          }

          return nextState;
        });
      }

      state = getStateFromURL(url, undefined);

      if (url != null) {
        lastHandledURLRef.current = url;
      }
    }

    const thenable: Thenable<
      PartialState<NavigationState> | typeof INVALID_LINK | undefined
    > = {
      then(
        onfulfilled?: (
          state: PartialState<NavigationState> | typeof INVALID_LINK | undefined
        ) => void
      ) {
        return Promise.resolve(onfulfilled ? onfulfilled(state) : state);
      },
    };

    return thenable;
  }, [getStateFromURL]);

  React.useEffect(() => {
    const listener = (url: string) => {
      const navigation = ref.current;

      if (!enabled || !navigation) {
        return;
      }

      // Ignore duplicate deliveries of the same link. The OS and some
      // wrappers can emit the URL more than once (e.g. cold-start URL
      // re-delivered on resume), and re-dispatching it would push the
      // target screens a second time.
      if (lastHandledURLRef.current === url) {
        return;
      }

      const rootState = navigation.getRootState();

      const parsedState = getStateFromURL(url, rootState);

      REACT_NAVIGATION_DEVTOOLS.get(navigation)?.listeners.forEach(
        (listener) => {
          listener({
            type: 'link',
            url,
            state: parsedState === INVALID_LINK ? undefined : parsedState,
          });
        }
      );

      if (parsedState === INVALID_LINK) {
        // The URL couldn't be parsed at all. Reset to an explicit home
        // state instead of leaving the previous navigation tree in place
        // while the app was asked to open an unhandled link.
        lastHandledURLRef.current = url;

        const homeState = getHomeState(configRef.current);

        if (homeState !== undefined) {
          navigation.resetRoot(homeState);
        }

        return;
      }

      const state = parsedState;

      if (state) {
        // Validate against the routes actually mounted in the navigation
        // tree rather than the linking config, so custom parsers aren't
        // rejected for names they resolve legitimately.
        const knownRouteNames = new Set(rootState?.routeNames ?? []);
        if (
          knownRouteNames.size > 0 &&
          !isStateRecoverable(state, knownRouteNames, {
            linkTargetOnly: true,
          })
        ) {
          // The link resolves to screens not registered in the current
          // configuration. Reset to an explicit home state instead of
          // dispatching a partial action against the current tree.
          const homeState = getHomeState(configRef.current);

          if (homeState !== undefined) {
            lastHandledURLRef.current = url;
            navigation.resetRoot(homeState);

            return;
          }

          return;
        }

        lastHandledURLRef.current = url;

        const action = getActionFromStateRef.current(state, configRef.current);

        if (action !== undefined) {
          try {
            navigation.dispatch({
              target: rootState?.key,
              ...action,
            });
          } catch (e) {
            // Ignore any errors from deep linking.
            // This could happen in case of malformed links, navigation object not being initialized etc.
            console.warn(
              `An error occurred when trying to handle the link '${url}': ${
                typeof e === 'object' && e != null && 'message' in e
                  ? e.message
                  : e
              }`
            );
          }
        } else {
          navigation.resetRoot(state);
        }
      }
    };

    return subscribe(listener);
  }, [enabled, getStateFromURL, prefixes, ref, subscribe]);

  return {
    getInitialState,
  };
}
