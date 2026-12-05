import {
  ActivityView,
  Container,
  SafeAreaProviderCompat,
} from '@react-navigation/elements/internal';
import {
  type NavigationRoute,
  type ParamListBase,
  StackActions,
  type TabNavigationState,
} from '@react-navigation/native';
import * as React from 'react';
import {
  Animated,
  Platform,
  type StyleProp,
  StyleSheet,
  type ViewStyle,
} from 'react-native';

import {
  FadeTransition,
  ShiftTransition,
} from '../TransitionConfigs/TransitionPresets';
import type {
  BottomTabBarProps,
  BottomTabDescriptor,
  BottomTabDescriptorMap,
  BottomTabNavigationConfig,
  BottomTabNavigationHelpers,
  BottomTabNavigationOptions,
  BottomTabSceneStyleInterpolator,
} from '../types';
import { BottomTabAnimationContext } from '../utils/BottomTabAnimationContext';
import { TabBarLayoutCallbackContext } from '../utils/TabBarLayoutCallbackContext';
import { TabBarLayoutContext } from '../utils/TabBarLayoutContext';
import { useAnimatedHashMap } from '../utils/useAnimatedHashMap';
import { useTabBarPosition } from '../utils/useTabBarPosition';
import { useTabTransitionState } from '../utils/useTabTransitionState';
import { BottomTabBar, getTabBarHeight } from './BottomTabBar';
import { Deferred } from './Deferred';
import { ScreenContent } from './ScreenContent';

type Props = BottomTabNavigationConfig & {
  state: TabNavigationState<ParamListBase>;
  navigation: BottomTabNavigationHelpers;
  descriptors: BottomTabDescriptorMap;
};

const NAMED_TRANSITIONS_PRESETS = {
  fade: FadeTransition,
  shift: ShiftTransition,
  none: {
    sceneStyleInterpolator: undefined,
    transitionSpec: {
      animation: 'timing',
      config: { duration: 0 },
    },
  },
} as const;

const useNativeDriver = Platform.OS !== 'web';

const hasAnimation = (options: BottomTabNavigationOptions) => {
  const { animation, transitionSpec } = options;

  if (animation) {
    return animation !== 'none';
  }

  return Boolean(transitionSpec);
};

const renderTabBarDefault = (props: BottomTabBarProps) => (
  <BottomTabBar {...props} />
);

export function BottomTabViewCustom({
  tabBar = renderTabBarDefault,
  state,
  navigation,
  descriptors,
}: Props) {
  const { routes } = state;
  const focusedRoute = routes[state.index];

  if (focusedRoute == null) {
    throw new Error(`Couldn't find a route at index ${state.index}.`);
  }

  const focusedRouteKey = focusedRoute.key;
  const focusedOptions = descriptors[focusedRouteKey]?.options;

  const tabAnims = useAnimatedHashMap(state);

  // Keep refs to values the transition runner needs without making the
  // runner identity change on every render. The runner is only ever invoked
  // through a ref inside the state machine, so stale closures are impossible.
  const stateRef = React.useRef(state);
  const descriptorsRef = React.useRef(descriptors);
  const tabAnimsRef = React.useRef(tabAnims);
  const navigationRef = React.useRef(navigation);

  React.useInsertionEffect(() => {
    stateRef.current = state;
    descriptorsRef.current = descriptors;
    tabAnimsRef.current = tabAnims;
    navigationRef.current = navigation;
  });

  // `popToTopOnBlur` runs as soon as a screen loses focus, even if its
  // transition is immediately interrupted by another navigation. This keeps
  // the blur-time behavior independent of whether the transition settles.
  const previousFocusedKeyForBlurRef = React.useRef(focusedRouteKey);

  React.useEffect(() => {
    const previousFocusedKey = previousFocusedKeyForBlurRef.current;

    previousFocusedKeyForBlurRef.current = focusedRouteKey;

    if (
      previousFocusedKey === focusedRouteKey ||
      !descriptors[previousFocusedKey]?.options.popToTopOnBlur
    ) {
      return;
    }

    const prevRoute = navigation
      .getState()
      .routes.find((route) => route.key === previousFocusedKey);

    if (
      prevRoute?.state?.type === 'stack' &&
      prevRoute.state.key &&
      ((prevRoute.state.index ?? prevRoute.state.routes.length - 1) > 0 ||
        prevRoute.state.routes[0]?.history?.length)
    ) {
      navigation.dispatch({
        ...StackActions.popToTop(),
        target: prevRoute.state.key,
      });
    }
  }, [descriptors, focusedRouteKey, navigation]);

  const runTransition = React.useCallback(
    (request: { fromKey: string; targetKey: string; generation: number }) => {
      const currentState = stateRef.current;
      const currentDescriptors = descriptorsRef.current;
      const currentTabAnims = tabAnimsRef.current;

      navigationRef.current.emit({
        type: 'transitionStart',
        target: request.targetKey,
      });

      const animations = currentState.routes.map((route, index) => {
        const descriptor = currentDescriptors[route.key];

        if (descriptor == null) {
          throw new Error(
            `Couldn't find a descriptor for route '${route.key}'.`
          );
        }

        const { options } = descriptor;
        const {
          animation = 'none',
          transitionSpec = NAMED_TRANSITIONS_PRESETS[animation].transitionSpec,
        } = options;

        let spec = transitionSpec;

        if (route.key !== request.fromKey && route.key !== request.targetKey) {
          // Don't animate if the screen is not previous one or new one
          // This will avoid flicker for screens not involved in the transition
          spec = NAMED_TRANSITIONS_PRESETS.none.transitionSpec;
        }

        spec = spec ?? NAMED_TRANSITIONS_PRESETS.none.transitionSpec;

        const toValue =
          index === currentState.index
            ? 0
            : index >= currentState.index
              ? 1
              : -1;

        const tabAnimation = currentTabAnims[route.key];

        if (tabAnimation == null) {
          throw new Error(
            `Couldn't find an animation for route '${route.key}'.`
          );
        }

        return Animated[spec.animation](tabAnimation, {
          ...spec.config,
          toValue,
          useNativeDriver,
        });
      });

      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let cancelled = false;
      let stopAnimation: () => void = () => {};

      const finished = new Promise<boolean>((resolve) => {
        const composite = Animated.parallel(animations);
        stopAnimation = () => composite.stop();

        composite.start(({ finished: didFinish }) => {
          if (cancelled || !didFinish) {
            // Stopped by `cancel` or a newer request; clear any pending grace
            // window and settle without emitting transitionEnd for a scene
            // that never became stable.
            if (graceTimer !== undefined) {
              clearTimeout(graceTimer);
              graceTimer = undefined;
            }

            resolve(false);

            return;
          }

          navigationRef.current.emit({
            type: 'transitionEnd',
            target: request.targetKey,
          });

          // Mirror the legacy timing: transitioning flags clear a short
          // grace window after the animation finishes. This aligns the
          // ActivityView pause delay with historical behavior and gives
          // blur-time actions room to land before the origin is paused.
          graceTimer = setTimeout(() => {
            graceTimer = undefined;
            resolve(true);
          }, 32);
        });
      });

      const cancel = () => {
        if (cancelled) {
          return;
        }

        cancelled = true;

        if (graceTimer !== undefined) {
          clearTimeout(graceTimer);
          graceTimer = undefined;
        }

        // Stopping the parallel animation invokes its callback with
        // `finished: false`, which resolves the promise above.
        stopAnimation();
      };

      return { finished, cancel };
    },
    []
  );

  const transition = useTabTransitionState({
    state,
    preloadedRouteKeys: state.preloadedRouteKeys,
    runTransition,
  });

  const isTransitioning = transition.phase.kind === 'transitioning';

  const tabBarPosition = useTabBarPosition(focusedOptions ?? {});

  const sidebar = tabBarPosition === 'left' || tabBarPosition === 'right';

  const [tabBarWidth, setTabBarWidth] = React.useState(0);
  const [tabBarHeight, setTabBarHeight] = React.useState(() =>
    sidebar
      ? 0
      : getTabBarHeight({
          state,
          descriptors,
          dimensions: SafeAreaProviderCompat.initialMetrics.frame,
          insets: SafeAreaProviderCompat.initialMetrics.insets,
          style: focusedOptions?.tabBarStyle,
        })
  );

  const onTabBarLayout = React.useCallback(
    ({ width, height }: { width: number; height: number }) => {
      setTabBarWidth(width);
      setTabBarHeight(height);
    },
    []
  );

  const tabBarLayoutWidth = sidebar ? tabBarWidth : 0;
  const tabBarLayoutHeight = sidebar ? 0 : tabBarHeight;

  const tabBarLayout = React.useMemo(
    () => ({ width: tabBarLayoutWidth, height: tabBarLayoutHeight }),
    [tabBarLayoutWidth, tabBarLayoutHeight]
  );

  const tabBarElement = (
    <TabBarLayoutCallbackContext.Provider key="tabbar" value={onTabBarLayout}>
      {tabBar({
        state: state,
        descriptors: descriptors,
        navigation: navigation,
      })}
    </TabBarLayoutCallbackContext.Provider>
  );

  return (
    <SafeAreaProviderCompat
      style={{
        flexDirection: sidebar ? 'row' : 'column',
      }}
    >
      {tabBarPosition === 'top' || tabBarPosition === 'left'
        ? tabBarElement
        : null}
      <Container key="screens" style={styles.screens}>
        {routes.map((route, index) => {
          const descriptor = descriptors[route.key];

          if (descriptor == null) {
            throw new Error(
              `Couldn't find a descriptor for route '${route.key}'.`
            );
          }

          const { lazy = true, inactiveBehavior = 'pause' } =
            descriptor.options;

          const isFocused = state.index === index;
          const isPreloaded = state.preloadedRouteKeys.includes(route.key);
          const isUnloading = transition.isUnloading(route.key);
          const isTransitionRoute = transition.transitionRouteKeys.has(
            route.key
          );

          const tabAnimation = tabAnims[route.key];

          if (tabAnimation == null) {
            throw new Error(
              `Couldn't find an animation for route '${route.key}'.`
            );
          }

          // For preloaded screens and if lazy is false,
          // keep them active so that the effects can run.
          // Routes participating in the active transition stay `inert`
          // (mounted, interactive content, effects retained) rather than
          // `paused`, matching the historical transition timing. Whether a
          // route may run non-cancellable initialization is independently
          // gated by the committed `loaded` chain below.
          const isActive =
            inactiveBehavior === 'none' ||
            isTransitionRoute ||
            isPreloaded ||
            (lazy === false && !transition.loaded.includes(route.key));

          return (
            <TabScene
              key={route.key}
              route={route}
              descriptor={descriptor}
              lazy={lazy}
              visible={
                isFocused ||
                isPreloaded ||
                transition.loaded.includes(route.key)
              }
              isFocused={isFocused}
              isActive={isActive}
              isTransitioning={isTransitioning}
              isUnloading={isUnloading}
              tabAnimation={tabAnimation}
              tabBarLayout={tabBarLayout}
            />
          );
        })}
      </Container>
      {tabBarPosition === 'bottom' || tabBarPosition === 'right'
        ? tabBarElement
        : null}
    </SafeAreaProviderCompat>
  );
}

type TabSceneProps = {
  route: NavigationRoute<ParamListBase, string>;
  descriptor: BottomTabDescriptor;
  lazy: boolean;
  visible: boolean;
  isFocused: boolean;
  isActive: boolean;
  isTransitioning: boolean;
  isUnloading: boolean;
  tabAnimation: Animated.Value;
  tabBarLayout: { width: number; height: number };
};

const TabScene = React.memo(function TabScene({
  route,
  descriptor,
  lazy,
  visible,
  isFocused,
  isActive,
  isTransitioning,
  isUnloading,
  tabAnimation,
  tabBarLayout,
}: TabSceneProps) {
  const { navigation, options, render } = descriptor;

  const {
    animation = 'none',
    sceneStyleInterpolator = NAMED_TRANSITIONS_PRESETS[animation]
      .sceneStyleInterpolator,
    sceneStyle: customSceneStyle,
  } = options;

  const animationEnabled = hasAnimation(descriptor.options);

  // A screen that is unloading during a transition must not receive focus
  // events: its effects are being torn down and any focus work would land on
  // a scene that is no longer the stable target.
  const focusAllowed = isFocused && !isUnloading;

  const content = (
    <AnimatedScreenContent
      key={route.key}
      progress={tabAnimation}
      animationEnabled={animationEnabled}
      sceneStyleInterpolator={sceneStyleInterpolator}
      style={[StyleSheet.absoluteFill, customSceneStyle]}
    >
      <ScreenContent
        isFocused={focusAllowed}
        route={route}
        navigation={navigation}
        options={options}
      >
        <TabBarLayoutContext.Provider value={tabBarLayout}>
          {render()}
        </TabBarLayoutContext.Provider>
      </ScreenContent>
    </AnimatedScreenContent>
  );

  return (
    <Deferred lazy={lazy} visible={visible}>
      <ActivityView
        mode={isFocused ? 'normal' : isActive ? 'inert' : 'paused'}
        visible={isFocused || isTransitioning}
        style={{
          ...StyleSheet.absoluteFill,
          zIndex: isFocused ? 0 : -1,
        }}
      >
        {content}
      </ActivityView>
    </Deferred>
  );
});

function AnimatedScreenContent({
  progress,
  animationEnabled,
  sceneStyleInterpolator,
  children,
  style,
}: {
  progress: Animated.Value;
  animationEnabled: boolean;
  sceneStyleInterpolator?: BottomTabSceneStyleInterpolator | undefined;
  children: React.ReactNode;
  style: StyleProp<ViewStyle>;
}) {
  const interpolationProps = React.useMemo(() => {
    return {
      current: { progress },
    };
  }, [progress]);

  const { sceneStyle } = sceneStyleInterpolator?.(interpolationProps) ?? {};

  return (
    <Animated.View
      style={[styles.scene, style, animationEnabled && sceneStyle]}
    >
      <BottomTabAnimationContext.Provider value={interpolationProps}>
        {children}
      </BottomTabAnimationContext.Provider>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  screens: {
    flex: 1,
    overflow: 'hidden',
  },
  scene: {
    flex: 1,
    pointerEvents: 'box-none',
  },
});
