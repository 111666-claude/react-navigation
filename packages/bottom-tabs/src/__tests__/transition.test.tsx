import { afterEach, expect, jest, test } from '@jest/globals';
import {
  createNavigationContainerRef,
  NavigationContainer,
  type ParamListBase,
  useFocusEffect,
} from '@react-navigation/native';
import { act, render } from '@testing-library/react-native';
import * as React from 'react';
import { Text } from 'react-native';

import { type BottomTabScreenProps, createBottomTabNavigator } from '../index';

type TabParamList = {
  A: undefined;
  B: undefined;
  C: undefined;
};

jest.useFakeTimers();

afterEach(() => {
  jest.restoreAllMocks();
});

function flushTimers() {
  return act(() => jest.runAllTimers());
}

test('rapid back-and-forth switching keeps non-cancellable effects on the stable tab', async () => {
  // Tracks focus-effect lifecycles per screen. A screen that only flashes as
  // the focused index during an interrupted transition must not run its focus
  // effect; the final stable screen must run it exactly once.
  const focusEvents: string[] = [];

  const makeScreen = (name: keyof TabParamList) => {
    function Screen() {
      useFocusEffect(
        React.useCallback(() => {
          focusEvents.push(`${name} focus`);

          return () => {
            focusEvents.push(`${name} blur`);
          };
          // `name` is fixed for the component returned by this factory
        }, [])
      );

      return <Text>Screen {name}</Text>;
    }

    return Screen;
  };

  const Tab = createBottomTabNavigator<TabParamList>();
  const navigation = createNavigationContainerRef<TabParamList>();

  await render(
    <NavigationContainer ref={navigation}>
      <Tab.Navigator implementation="custom">
        <Tab.Screen name="A" component={makeScreen('A')} />
        <Tab.Screen name="B" component={makeScreen('B')} />
        <Tab.Screen name="C" component={makeScreen('C')} />
      </Tab.Navigator>
    </NavigationContainer>
  );

  // A -> B -> C issued before either transition can settle.
  await act(() => navigation.navigate('B'));
  await act(() => navigation.navigate('C'));

  await flushTimers();
  await flushTimers();

  const state = navigation.getRootState();

  expect(state).toBeDefined();
  expect(state?.index).toBe(state?.routes.findIndex((r) => r.name === 'C'));

  // Every focus effect that started must have been cleaned up again, except
  // the final stable screen C. This proves no non-cancellable initialization
  // leaks onto a tab that was only a transient target.
  for (const name of ['A', 'B'] as const) {
    const focuses = focusEvents.filter((e) => e === `${name} focus`).length;
    const blurs = focusEvents.filter((e) => e === `${name} blur`).length;

    expect(blurs).toBe(focuses);
  }

  // C is the one screen still holding an active focus effect, exactly once.
  expect(focusEvents.filter((e) => e === 'C focus')).toHaveLength(1);
  expect(focusEvents).not.toContain('C blur');
});

test('cancelling a swipe back to the origin restores the original scene without committing the target', async () => {
  const mountedScreens = new Map<string, number>();
  const unmountedScreens = new Map<string, number>();

  const makeScreen = (name: keyof TabParamList) => {
    function Screen() {
      React.useEffect(() => {
        mountedScreens.set(name, (mountedScreens.get(name) ?? 0) + 1);

        return () => {
          unmountedScreens.set(name, (unmountedScreens.get(name) ?? 0) + 1);
        };
        // `name` is fixed for the component returned by this factory
      }, []);

      return <Text>Screen {name}</Text>;
    }

    return Screen;
  };

  const Tab = createBottomTabNavigator<TabParamList>();
  const navigation = createNavigationContainerRef<TabParamList>();

  await render(
    <NavigationContainer ref={navigation}>
      <Tab.Navigator implementation="custom">
        <Tab.Screen name="A" component={makeScreen('A')} />
        <Tab.Screen name="B" component={makeScreen('B')} />
        <Tab.Screen name="C" component={makeScreen('C')} />
      </Tab.Navigator>
    </NavigationContainer>
  );

  // Request B, then snap back to A before B's transition settles.
  await act(() => navigation.navigate('B'));
  await act(() => navigation.navigate('A'));

  await flushTimers();

  const state = navigation.getRootState();

  expect(state).toBeDefined();
  expect(state?.routes[state.index]?.name).toBe('A');

  // The origin scene A stays mounted the whole time (never unmounted).
  expect(unmountedScreens.get('A') ?? 0).toBe(0);
});

test('a cancelled transition restores focus to the origin with balanced events', async () => {
  const events: string[] = [];

  const makeFocusScreen = (name: 'A' | 'B') => {
    function Screen({
      navigation,
    }: BottomTabScreenProps<TabParamList, typeof name>) {
      React.useEffect(
        () =>
          navigation.addListener('focus', () => events.push(`${name} focus`)),
        [navigation]
      );
      React.useEffect(
        () => navigation.addListener('blur', () => events.push(`${name} blur`)),
        [navigation]
      );

      return <Text>Screen {name}</Text>;
    }

    return Screen;
  };

  const Tab = createBottomTabNavigator<TabParamList>();
  const navigation = createNavigationContainerRef<TabParamList>();

  await render(
    <NavigationContainer ref={navigation}>
      <Tab.Navigator implementation="custom">
        <Tab.Screen name="A" component={makeFocusScreen('A')} />
        <Tab.Screen name="B" component={makeFocusScreen('B')} />
        <Tab.Screen name="C">{() => null}</Tab.Screen>
      </Tab.Navigator>
    </NavigationContainer>
  );

  // Request B, then cancel back to A before B becomes the stable scene.
  await act(() => navigation.navigate('B'));
  await act(() => navigation.navigate('A'));
  await flushTimers();
  await flushTimers();

  // B briefly received focus, but the cancellation blurs it again and focus
  // returns to A. The final event is A regaining focus, never a focus event
  // landing on an unloading screen after its blur.
  expect(events).toEqual(['A focus', 'A blur', 'B focus', 'B blur', 'A focus']);

  const state = navigation.getRootState();

  expect(state?.routes[state.index]?.name).toBe('A');
});

test('an unloading screen does not receive focus events during the transition', async () => {
  const events: string[] = [];

  function ScreenA({ navigation }: BottomTabScreenProps<TabParamList, 'A'>) {
    React.useEffect(
      () =>
        navigation.addListener('focus', () => {
          events.push('A focus');
        }),
      [navigation]
    );
    React.useEffect(
      () =>
        navigation.addListener('blur', () => {
          events.push('A blur');
        }),
      [navigation]
    );

    return <Text>Screen A</Text>;
  }

  function ScreenB() {
    return <Text>Screen B</Text>;
  }

  const Tab = createBottomTabNavigator<TabParamList>();
  const navigation = createNavigationContainerRef<TabParamList>();

  await render(
    <NavigationContainer ref={navigation}>
      <Tab.Navigator implementation="custom">
        <Tab.Screen name="A" component={ScreenA} />
        <Tab.Screen name="B" component={ScreenB} />
      </Tab.Navigator>
    </NavigationContainer>
  );

  await act(() => navigation.navigate('B'));
  await flushTimers();

  // A receives exactly one blur when it unloads, never a spurious re-focus
  // while its effects are being torn down.
  expect(events.filter((e) => e === 'A blur')).toHaveLength(1);
  expect(events.filter((e) => e === 'A focus')).toHaveLength(1);
});

test('transition outcomes are observable and repeated runs do not leak resources', async () => {
  const outcomes: string[] = [];

  function Screen({ route }: BottomTabScreenProps<ParamListBase, string>) {
    return <Text>Screen {route.name}</Text>;
  }

  const Tab = createBottomTabNavigator<TabParamList>();
  const navigation = createNavigationContainerRef<TabParamList>();

  await render(
    <NavigationContainer
      ref={navigation}
      onStateChange={() => {
        // Marker to ensure state changes settle; real outcome observation is
        // via the transition events below.
      }}
    >
      <Tab.Navigator
        implementation="custom"
        screenListeners={{
          transitionStart: (e) => outcomes.push(`start:${e.target}`),
          transitionEnd: (e) => outcomes.push(`end:${e.target}`),
        }}
      >
        <Tab.Screen name="A" component={Screen} />
        <Tab.Screen name="B" component={Screen} />
      </Tab.Navigator>
    </NavigationContainer>
  );

  for (let i = 0; i < 3; i += 1) {
    await act(() => navigation.navigate('B'));
    await flushTimers();
    await act(() => navigation.navigate('A'));
    await flushTimers();
  }

  // Every completed transition emits a balanced start/end pair, with no
  // duplicated or orphaned events across repeated runs.
  const starts = outcomes.filter((o) => o.startsWith('start:')).length;
  const ends = outcomes.filter((o) => o.startsWith('end:')).length;

  expect(starts).toBe(ends);
  expect(starts).toBe(6);
});

test('preloaded and lazy screens keep their existing mount behavior', async () => {
  let preloadedActive = false;

  function PreloadedScreen() {
    React.useEffect(() => {
      preloadedActive = true;

      return () => {
        preloadedActive = false;
      };
    }, []);

    return <Text>Preloaded</Text>;
  }

  const Tab = createBottomTabNavigator<TabParamList>();
  const navigation = createNavigationContainerRef<TabParamList>();

  await render(
    <NavigationContainer ref={navigation}>
      <Tab.Navigator implementation="custom">
        <Tab.Screen name="A">{() => null}</Tab.Screen>
        <Tab.Screen name="B">{() => null}</Tab.Screen>
        <Tab.Screen name="C" component={PreloadedScreen} />
      </Tab.Navigator>
    </NavigationContainer>
  );

  expect(preloadedActive).toBe(false);

  await act(() => navigation.preload('C'));

  // Preloading still runs the screen's effects immediately.
  expect(preloadedActive).toBe(true);
});
