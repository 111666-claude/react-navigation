import 'react-native-gesture-handler/jestSetup';

import { afterEach, expect, jest, test } from '@jest/globals';
import {
  createNavigationContainerRef,
  DrawerActions,
  NavigationContainer,
  type NavigationContainerRef,
} from '@react-navigation/native';
import { act, render } from '@testing-library/react-native';
import { BackHandler, Text, View } from 'react-native';
import { setUpTests } from 'react-native-reanimated';

import { createDrawerNavigator } from '../index';

setUpTests();

type DrawerParamList = {
  A: undefined;
  B: undefined;
};

jest.useFakeTimers();

jest.mock('react-native-worklets', () =>
  require('react-native-worklets/src/mock')
);

afterEach(() => {
  jest.restoreAllMocks();
});

type GestureConfig = {
  onBegin: (event: { x: number }) => void;
  onActivate: (event: { x: number; translationX: number }) => void;
  onUpdate: (event: {
    x: number;
    changeX: number;
    translationX: number;
  }) => void;
  onDeactivate: (event: {
    canceled: boolean;
    translationX: number;
    velocityX: number;
    changeX: number;
    x: number;
  }) => void;
  onFinalize: () => void;
};

type Harness = {
  navigation: NavigationContainerRef<DrawerParamList>;
  gesture: GestureConfig;
  events: string[];
};

async function setupHarness(options?: {
  defaultStatus?: 'open' | 'closed';
  drawerPosition?: 'left' | 'right';
}): Promise<Harness> {
  const events: string[] = [];
  let gesture: GestureConfig | undefined;

  const Drawer = createDrawerNavigator<DrawerParamList>();
  const navigation = createNavigationContainerRef<DrawerParamList>();

  function Screen() {
    return (
      <View>
        <Text>Screen</Text>
      </View>
    );
  }

  await render(
    <NavigationContainer
      ref={navigation}
      onReady={() => {
        navigation.addListener('__unsafe_event__', (e) => {
          const inner = (
            e as { data: { type: string; data?: { closing: boolean } } }
          ).data;

          if (inner.type.startsWith('transition')) {
            events.push(`${inner.type}:${inner.data?.closing}`);
          } else if (inner.type.startsWith('gesture')) {
            events.push(inner.type);
          }
        });
      }}
    >
      <Drawer.Navigator
        defaultStatus={options?.defaultStatus}
        screenOptions={{
          drawerPosition: options?.drawerPosition,
          configureGestureHandler: (config) => {
            gesture = config as unknown as GestureConfig;
            return config;
          },
        }}
      >
        <Drawer.Screen name="A" component={Screen} />
        <Drawer.Screen name="B" component={Screen} />
      </Drawer.Navigator>
    </NavigationContainer>
  );

  await flush();

  if (gesture == null) {
    throw new Error('Gesture config was not captured');
  }

  return { navigation, gesture, events };
}

const flush = async () => {
  await act(async () => {});
  await act(async () => jest.runAllTimers());
};

const isDrawerOpen = (navigation: NavigationContainerRef<DrawerParamList>) => {
  const state = navigation.getRootState() as {
    history?: { type: string }[];
  };

  return state.history?.some((entry) => entry.type === 'drawer') ?? false;
};

test('cancelled gesture while navigating converges on the closed target', async () => {
  const { navigation, gesture, events } = await setupHarness();

  // Open the drawer first
  await act(async () => navigation.dispatch(DrawerActions.openDrawer()));
  await flush();
  expect(isDrawerOpen(navigation)).toBe(true);

  // Start a closing drag, leaving the drawer halfway
  await act(async () => {
    gesture.onActivate({ x: 100, translationX: 0 });
    gesture.onUpdate({ x: 50, changeX: -50, translationX: -50 });
  });
  await flush();

  // Gesture is cancelled at the same time navigation jumps to another route
  // (which closes the drawer). The drawer must end up closed, not half-open.
  await act(async () => {
    gesture.onDeactivate({
      canceled: true,
      translationX: -50,
      velocityX: 0,
      changeX: 0,
      x: 50,
    });
    navigation.navigate('B');
  });
  await flush();
  await flush();

  expect(isDrawerOpen(navigation)).toBe(false);

  // Exactly one closing transition completes, even though the gesture was
  // cancelled and a navigation happened concurrently.
  const closingEnds = events.filter((event) => event === 'transitionEnd:true');
  expect(closingEnds).toHaveLength(1);
  expect(events).toContain('gestureCancel');
});

test('cancelled gesture without navigation returns to the open target', async () => {
  const { navigation, gesture } = await setupHarness();

  await act(async () => navigation.dispatch(DrawerActions.openDrawer()));
  await flush();

  await act(async () => {
    gesture.onActivate({ x: 100, translationX: 0 });
    gesture.onUpdate({ x: 50, changeX: -50, translationX: -50 });
  });
  await flush();

  // Cancelled on its own: drawer was open, so it must settle back open
  await act(async () => {
    gesture.onDeactivate({
      canceled: true,
      translationX: -50,
      velocityX: 0,
      changeX: 0,
      x: 50,
    });
  });
  await flush();
  expect(isDrawerOpen(navigation)).toBe(true);
});

test('repeated open/close dispatches leave a single consistent state', async () => {
  const { navigation, events } = await setupHarness();

  await act(async () => {
    navigation.dispatch(DrawerActions.openDrawer());
    navigation.dispatch(DrawerActions.closeDrawer());
    navigation.dispatch(DrawerActions.openDrawer());
  });
  await flush();

  expect(isDrawerOpen(navigation)).toBe(true);

  await act(async () => {
    navigation.dispatch(DrawerActions.closeDrawer());
    navigation.dispatch(DrawerActions.closeDrawer());
  });
  await flush();

  expect(isDrawerOpen(navigation)).toBe(false);

  // Every open/close transition that started must finish exactly once.
  const starts = events.filter((e) => e.startsWith('transitionStart'));
  const ends = events.filter((e) => e.startsWith('transitionEnd'));
  expect(ends).toHaveLength(starts.length);
});

test('edge drag beyond threshold opens the drawer from closed', async () => {
  const { navigation, gesture } = await setupHarness();

  expect(isDrawerOpen(navigation)).toBe(false);

  await act(async () => {
    gesture.onBegin({ x: 5 });
    gesture.onActivate({ x: 5, translationX: 0 });
    gesture.onUpdate({ x: 120, changeX: 120, translationX: 120 });
    gesture.onDeactivate({
      canceled: false,
      translationX: 120,
      velocityX: 0,
      changeX: 0,
      x: 120,
    });
  });
  await flush();

  expect(isDrawerOpen(navigation)).toBe(true);
});

test('edge drag on the right in RTL opens the drawer', async () => {
  const { navigation, gesture } = await setupHarness({
    drawerPosition: 'right',
  });

  await act(async () => {
    gesture.onBegin({ x: 360 });
    gesture.onActivate({ x: 360, translationX: 0 });
    gesture.onUpdate({ x: 240, changeX: -120, translationX: -120 });
    gesture.onDeactivate({
      canceled: false,
      translationX: -120,
      velocityX: 0,
      changeX: 0,
      x: 240,
    });
  });
  await flush();

  expect(isDrawerOpen(navigation)).toBe(true);
});

test('unmounting while a gesture is active removes the back handler', async () => {
  const subscriptions: { remove: jest.Mock }[] = [];
  const addSpy = jest
    .spyOn(BackHandler, 'addEventListener')
    .mockImplementation(() => {
      const subscription = {
        remove: jest.fn(),
      } as unknown as ReturnType<typeof BackHandler.addEventListener>;
      subscriptions.push(subscription as unknown as { remove: jest.Mock });
      return subscription;
    });

  const { navigation, gesture, unmount } = await renderHarnessWithUnmount();

  await act(async () => navigation.dispatch(DrawerActions.openDrawer()));
  await flush();

  // A hardware back subscription exists while the drawer is open
  expect(addSpy).toHaveBeenCalled();
  expect(subscriptions.length).toBeGreaterThan(0);

  await act(async () => {
    gesture.onActivate({ x: 100, translationX: 0 });
    gesture.onUpdate({ x: 50, changeX: -50, translationX: -50 });
  });

  await act(async () => {
    unmount();
  });

  // Every subscription added must have been removed exactly once
  for (const subscription of subscriptions) {
    expect(subscription.remove).toHaveBeenCalledTimes(1);
  }
});

async function renderHarnessWithUnmount(): Promise<
  Harness & { unmount: () => void }
> {
  const events: string[] = [];
  let gesture: GestureConfig | undefined;

  const Drawer = createDrawerNavigator<DrawerParamList>();
  const navigation = createNavigationContainerRef<DrawerParamList>();

  function Screen() {
    return (
      <View>
        <Text>Screen</Text>
      </View>
    );
  }

  const { unmount } = await render(
    <NavigationContainer ref={navigation}>
      <Drawer.Navigator
        screenOptions={{
          configureGestureHandler: (config) => {
            gesture = config as unknown as GestureConfig;
            return config;
          },
        }}
      >
        <Drawer.Screen name="A" component={Screen} />
      </Drawer.Navigator>
    </NavigationContainer>
  );

  await flush();

  if (gesture == null) {
    throw new Error('Gesture config was not captured');
  }

  return { navigation, gesture, events, unmount };
}
