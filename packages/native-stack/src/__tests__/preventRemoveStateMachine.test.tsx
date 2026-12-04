import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from '@jest/globals';
import {
  createNavigationContainerRef,
  type NavigationAction,
  NavigationContainer,
  usePreventRemove,
} from '@react-navigation/native';
import {
  act,
  fireEvent,
  render,
  type RenderResult,
} from '@testing-library/react-native';
import { Text } from 'react-native';

import { createNativeStackNavigator } from '../index';

type ParamList = {
  A: undefined;
  B: undefined;
  C: undefined;
  D: undefined;
};

beforeEach(() => {
  jest.useFakeTimers();
  // Some sequences exercise the existing "removed natively but not in JS"
  // diagnostic, which the shared jest setup turns into a thrown error.
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

type HarnessOptions = {
  protectedRoute?: 'B' | 'C';
  initialIndex?: number;
  routes?: { name: keyof ParamList }[];
};

type Harness = {
  navigation: ReturnType<typeof createNavigationContainerRef<ParamList>>;
  onPreventRemove: jest.Mock;
  capturedActions: NavigationAction[];
  routeNames: () => string[];
  fireNative: (
    name:
      | 'dismissed'
      | 'nativeDismissCancelled'
      | 'gestureCancel'
      | 'headerBackButtonClicked',
    text: string,
    dismissCount?: number
  ) => Promise<void>;
  confirmLatest: () => Promise<void>;
  getByText: RenderResult['getByText'];
  queryByText: RenderResult['queryByText'];
  unmount: () => void;
};

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const Stack = createNativeStackNavigator<ParamList>();
  const navigation = createNavigationContainerRef<ParamList>();

  const onPreventRemove = jest.fn();
  const capturedActions: NavigationAction[] = [];

  const Plain = ({ route }: { route: { name: string } }) => (
    <Text>Screen {route.name}</Text>
  );

  const Protected = ({ route }: { route: { name: string } }) => {
    usePreventRemove(true, ({ data }) => {
      onPreventRemove(route.name);
      capturedActions.push(data.action);
    });

    return <Text>Screen {route.name}</Text>;
  };

  const routes = options.routes ?? [
    { name: 'A' as const },
    { name: 'B' as const },
    { name: 'C' as const },
  ];
  const initialIndex = options.initialIndex ?? routes.length - 1;

  const view = await render(
    <NavigationContainer
      ref={navigation}
      initialState={{ index: initialIndex, routes } as any}
    >
      <Stack.Navigator>
        <Stack.Screen name="A" component={Plain} />
        <Stack.Screen
          name="B"
          component={options.protectedRoute === 'B' ? Protected : Plain}
        />
        <Stack.Screen
          name="C"
          component={options.protectedRoute === 'C' ? Protected : Plain}
        />
        <Stack.Screen name="D" component={Plain} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  const routeNames = () =>
    navigation.getRootState()?.routes.map((route) => route.name) ?? [];

  const fireNative: Harness['fireNative'] = async (
    name,
    text,
    dismissCount
  ) => {
    const element = view.getByText(text, { includeHiddenElements: true });

    if (name === 'headerBackButtonClicked' || name === 'gestureCancel') {
      await fireEvent(element, name);
    } else {
      await fireEvent(element, name, {
        nativeEvent: { dismissCount: dismissCount ?? 1 },
      });
    }
  };

  const confirmLatest = async () => {
    const action = capturedActions.at(-1);

    if (action == null) {
      throw new Error('Expected a captured prevent-remove action');
    }

    await act(() => {
      navigation.dispatch(action);
    });
  };

  return {
    navigation,
    onPreventRemove,
    capturedActions,
    routeNames,
    fireNative,
    confirmLatest,
    getByText: view.getByText.bind(view),
    queryByText: view.queryByText.bind(view),
    unmount: view.unmount,
  };
}

describe('preventRemove native dismissal state machine', () => {
  test('coalesces repeated cancel callbacks for the same dismissal', async () => {
    const env = await createHarness({ protectedRoute: 'B' });

    // Native iOS reports a multi-screen dismiss (C and the protected B).
    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);

    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.onPreventRemove).toHaveBeenLastCalledWith('B');
    expect(env.routeNames()).toEqual(['A', 'B', 'C']);
    expect(
      env.getByText('Screen B', { includeHiddenElements: true })
    ).toBeTruthy();
    expect(env.getByText('Screen C')).toBeTruthy();

    // Duplicate delivery of the same native cancellation must not re-run the
    // business confirmation or dispatch another chained dismissal.
    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);
    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);

    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.routeNames()).toEqual(['A', 'B', 'C']);

    // Confirming the single captured action commits the removal through the
    // existing protocol and does not invoke the callback again.
    await env.confirmLatest();

    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.routeNames()).toEqual(['A']);
    expect(
      env.queryByText('Screen B', { includeHiddenElements: true })
    ).toBeNull();
    expect(
      env.queryByText('Screen C', { includeHiddenElements: true })
    ).toBeNull();
  });

  test('coalesces the dismissed and dismiss-cancelled reports of one race', async () => {
    const env = await createHarness({ protectedRoute: 'B' });

    // The gesture completed natively (onDismissed) while the prevention flag
    // was still propagating, followed by the cancellation/restore report.
    await env.fireNative('dismissed', 'Screen C', 2);
    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);
    await env.fireNative('dismissed', 'Screen C', 2);

    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.routeNames()).toEqual(['A', 'B', 'C']);

    await env.confirmLatest();

    expect(env.routeNames()).toEqual(['A']);
    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
  });

  test('releasing a pending confirmation with gesture cancel allows a new request', async () => {
    const env = await createHarness({ protectedRoute: 'B' });

    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);
    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);

    // User cancels the interactive gesture: the pending session is cancelled
    // and the screen stays visible.
    await env.fireNative('gestureCancel', 'Screen C');

    expect(env.routeNames()).toEqual(['A', 'B', 'C']);
    expect(env.getByText('Screen C')).toBeTruthy();

    // A brand new back gesture is processed and asks for confirmation again.
    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);

    expect(env.onPreventRemove).toHaveBeenCalledTimes(2);
    expect(env.routeNames()).toEqual(['A', 'B', 'C']);

    await env.confirmLatest();

    expect(env.routeNames()).toEqual(['A']);
  });

  test('processes later navigation requests after a rejected prevention', async () => {
    const env = await createHarness({ protectedRoute: 'B' });

    // First back attempt is blocked by B's prevention; the business declines
    // (it never dispatches the captured action).
    await env.fireNative('nativeDismissCancelled', 'Screen C', 2);
    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.routeNames()).toEqual(['A', 'B', 'C']);

    // A normal push still works and is not blocked by the pending session.
    await act(() => env.navigation.navigate('D'));
    expect(env.routeNames()).toEqual(['A', 'B', 'C', 'D']);
    expect(env.getByText('Screen D')).toBeTruthy();

    // A subsequent back on the new top screen removes only D (no prevention
    // there), and does not re-trigger B's confirmation.
    await env.fireNative('nativeDismissCancelled', 'Screen D', 1);

    expect(env.routeNames()).toEqual(['A', 'B', 'C']);
    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.getByText('Screen C')).toBeTruthy();
  });

  test('header back on an unprotected screen pops normally', async () => {
    const env = await createHarness({
      routes: [{ name: 'A' }, { name: 'B' }],
    });

    await env.fireNative('headerBackButtonClicked', 'Screen B');

    expect(env.routeNames()).toEqual(['A']);
    expect(env.onPreventRemove).not.toHaveBeenCalled();
  });

  test('header back on a protected screen is coalesced and confirmable', async () => {
    const env = await createHarness({
      protectedRoute: 'B',
      routes: [{ name: 'A' }, { name: 'B' }],
    });

    await env.fireNative('headerBackButtonClicked', 'Screen B');
    await env.fireNative('headerBackButtonClicked', 'Screen B');

    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
    expect(env.routeNames()).toEqual(['A', 'B']);

    await env.confirmLatest();

    expect(env.routeNames()).toEqual(['A']);
    expect(env.onPreventRemove).toHaveBeenCalledTimes(1);
  });
});
