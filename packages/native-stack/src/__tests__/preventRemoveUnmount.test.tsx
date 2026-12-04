import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import {
  createNavigationContainerRef,
  NavigationContainer,
  usePreventRemove,
} from '@react-navigation/native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { createNativeStackNavigator } from '../index';

type ParamList = {
  A: undefined;
  B: undefined;
  C: undefined;
};

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('unmounting the navigator cancels a pending prevent-remove confirmation', async () => {
  const Stack = createNativeStackNavigator<ParamList>();
  const navigation = createNavigationContainerRef<ParamList>();

  const onPreventRemove = jest.fn();

  const Plain = ({ route }: { route: { name: string } }) => (
    <Text>Screen {route.name}</Text>
  );

  const Protected = ({ route }: { route: { name: string } }) => {
    usePreventRemove(true, () => {
      onPreventRemove(route.name);
    });

    return <Text>Screen {route.name}</Text>;
  };

  const view = await render(
    <NavigationContainer
      ref={navigation}
      initialState={{
        index: 2,
        routes: [{ name: 'A' }, { name: 'B' }, { name: 'C' }],
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="A" component={Plain} />
        <Stack.Screen name="B" component={Protected} />
        <Stack.Screen name="C" component={Plain} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  // A multi-screen native cancellation reaches the protected B and leaves a
  // pending confirmation in the coordinator.
  await fireEvent(
    screen.getByText('Screen C', { includeHiddenElements: true }),
    'nativeDismissCancelled',
    { nativeEvent: { dismissCount: 2 } }
  );

  expect(onPreventRemove).toHaveBeenCalledTimes(1);
  expect(navigation.getRootState()?.routes.map((r) => r.name)).toEqual([
    'A',
    'B',
    'C',
  ]);

  // Tearing the tree down while the confirmation is pending must not throw
  // or produce a late state update / callback.
  await act(async () => {
    await view.unmount();
  });

  jest.runOnlyPendingTimers();

  expect(onPreventRemove).toHaveBeenCalledTimes(1);
});
