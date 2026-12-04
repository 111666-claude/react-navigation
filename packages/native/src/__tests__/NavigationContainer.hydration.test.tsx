import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import {
  createNavigationContainerRef,
  createNavigatorFactory,
  type NavigatorScreenParams,
  type ParamListBase,
  StackRouter,
  useNavigationBuilder,
} from '@react-navigation/core';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Linking, Text } from 'react-native';

import { NavigationContainer } from '../NavigationContainer';
import type { LinkingOptions } from '../types';

const createStackNavigator = createNavigatorFactory((props: any) => {
  const { state, descriptors, render } = useNavigationBuilder(
    StackRouter,
    props
  );

  const route = state.routes[state.index];

  return render(route ? descriptors[route.key]?.render() : null);
});

const TestScreen = ({ route }: any): any => (
  <Text>
    {route.name}
    {JSON.stringify(route.params)}
  </Text>
);

const linkingConfig = {
  config: {
    screens: {
      Home: '',
      Profile: 'profile/:user',
    },
  },
};

beforeEach(() => {
  jest.mocked(Linking.getInitialURL).mockResolvedValue(null);
  jest.mocked(Linking.addEventListener).mockReturnValue({
    remove: () => {},
  });
});

afterEach(() => {
  jest.clearAllMocks();
});

const suppressConsoleErrors = () =>
  jest.spyOn(console, 'error').mockImplementation(() => {});

test('hydrates a valid deep link instead of the persisted state', async () => {
  const Stack = createStackNavigator();

  jest
    .mocked(Linking.getInitialURL)
    .mockResolvedValue('example://profile/jane');

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      persistor={{
        persist() {},
        restore: () => JSON.stringify({ routes: [{ name: 'Home' }] }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() =>
    expect(navigation.getCurrentRoute()?.name).toBe('Profile')
  );

  expect(navigation.getCurrentRoute()?.params).toEqual({ user: 'jane' });
});

test('falls back to the home route when the initial link is invalid', async () => {
  const Stack = createStackNavigator();

  jest
    .mocked(Linking.getInitialURL)
    .mockResolvedValue('example://removed-screen');

  const spy = suppressConsoleErrors();
  const onHydrationFailure = jest.fn();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      onHydrationFailure={onHydrationFailure}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Home'));

  expect(screen.getByText('Home')).toBeOnTheScreen();
  expect(onHydrationFailure).toHaveBeenCalledWith('invalid-link', undefined);

  spy.mockRestore();
});

test('uses the configured fallback route for invalid links', async () => {
  const Stack = createStackNavigator();

  jest
    .mocked(Linking.getInitialURL)
    .mockResolvedValue('example://removed-screen');

  const spy = suppressConsoleErrors();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      fallbackRouteName="Profile"
      onHydrationFailure={() => {}}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() =>
    expect(navigation.getCurrentRoute()?.name).toBe('Profile')
  );

  spy.mockRestore();
});

test('restores persisted state when no deep link is present', async () => {
  const Stack = createStackNavigator();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      persistor={{
        persist() {},
        restore: () =>
          JSON.stringify({
            routes: [{ name: 'Profile', params: { user: 'jane' } }],
          }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() =>
    expect(navigation.getCurrentRoute()?.name).toBe('Profile')
  );
});

test('migrates versioned persisted state before hydration', async () => {
  const Stack = createStackNavigator();

  const migrate = jest.fn((state: any, _version: number) => ({
    routes: [
      ...state.routes,
      { name: 'Profile', params: { user: 'migrated' } },
    ],
  }));

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      persistor={{
        version: 2,
        migrate,
        persist() {},
        restore: () =>
          JSON.stringify({
            version: 1,
            state: { routes: [{ name: 'Home' }] },
          }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(migrate).toHaveBeenCalledTimes(1));
  expect(migrate).toHaveBeenCalledWith({ routes: [{ name: 'Home' }] }, 1);

  await waitFor(() =>
    expect(navigation.getCurrentRoute()?.name).toBe('Profile')
  );
  expect(navigation.getCurrentRoute()?.params).toEqual({
    user: 'migrated',
  });
});

test('discards persisted state written by a newer client', async () => {
  const Stack = createStackNavigator();

  const spy = suppressConsoleErrors();
  const onHydrationFailure = jest.fn();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      onHydrationFailure={onHydrationFailure}
      persistor={{
        version: 1,
        persist() {},
        restore: () =>
          JSON.stringify({
            version: 2,
            state: { routes: [{ name: 'Profile' }] },
          }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Home'));

  expect(onHydrationFailure).toHaveBeenCalledWith(
    'unsupported-version',
    expect.any(Error)
  );

  spy.mockRestore();
});

test('degrades to home when a migration throws', async () => {
  const Stack = createStackNavigator();

  const spy = suppressConsoleErrors();
  const onHydrationFailure = jest.fn();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      onHydrationFailure={onHydrationFailure}
      persistor={{
        version: 2,
        migrate: () => {
          throw new Error('cannot convert');
        },
        persist() {},
        restore: () =>
          JSON.stringify({
            version: 1,
            state: { routes: [{ name: 'Home' }] },
          }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Home'));

  expect(onHydrationFailure).toHaveBeenCalledWith(
    'migration-failed',
    expect.any(Error)
  );

  spy.mockRestore();
});

test('degrades to home when persisted routes are no longer registered', async () => {
  const Stack = createStackNavigator();

  const spy = suppressConsoleErrors();
  const onHydrationFailure = jest.fn();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      onHydrationFailure={onHydrationFailure}
      persistor={{
        persist() {},
        restore: () => JSON.stringify({ routes: [{ name: 'RemovedScreen' }] }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Home'));

  expect(onHydrationFailure).toHaveBeenCalledWith(
    'unrecoverable-state',
    undefined
  );

  spy.mockRestore();
});

test('supports legacy unversioned persisted data alongside versioned clients', async () => {
  const Stack = createStackNavigator();

  const migrate = jest.fn((state: any, _version: number) => state);

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      persistor={{
        version: 2,
        migrate,
        persist() {},
        restore: () => JSON.stringify({ routes: [{ name: 'Home' }] }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(migrate).toHaveBeenCalledTimes(1));
  expect(migrate).toHaveBeenCalledWith({ routes: [{ name: 'Home' }] }, 0);

  await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Home'));
});

test('keeps the fallback rendered until both link and persisted state resolve', async () => {
  const Stack = createStackNavigator();

  const { promise, resolve } = Promise.withResolvers<string | undefined>();

  jest.mocked(Linking.getInitialURL).mockImplementation(() => promise);

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer
      ref={navigation}
      linking={linkingConfig}
      fallback={<Text>Loading</Text>}
      persistor={{
        persist() {},
        restore: () => JSON.stringify({ routes: [{ name: 'Home' }] }),
      }}
    >
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  expect(screen.getByText('Loading')).toBeOnTheScreen();

  await act(() => {
    resolve(undefined);
  });

  await waitFor(() =>
    expect(screen.queryByText('Loading')).not.toBeOnTheScreen()
  );

  expect(navigation.getCurrentRoute()?.name).toBe('Home');
});

test('hydrates nested deep links with URL params in one pass', async () => {
  type InnerParamList = {
    Feed: undefined;
    Details: { id: string };
  };

  type RootParamList = {
    Home: NavigatorScreenParams<InnerParamList>;
  };

  const RootStack = createStackNavigator<RootParamList>();
  const InnerStack = createStackNavigator<InnerParamList>();

  const Nested = () => (
    <InnerStack.Navigator initialRouteName="Feed">
      <InnerStack.Screen name="Feed" component={TestScreen} />
      <InnerStack.Screen name="Details" component={TestScreen} />
    </InnerStack.Navigator>
  );

  jest.mocked(Linking.getInitialURL).mockResolvedValue('example://details/42');

  const navigation = createNavigationContainerRef<RootParamList>();

  const linking: LinkingOptions<RootParamList> = {
    config: {
      screens: {
        Home: {
          path: '',
          screens: {
            Feed: 'feed',
            Details: 'details/:id',
          },
        },
      },
    },
  };

  await render(
    <NavigationContainer ref={navigation} linking={linking}>
      <RootStack.Navigator>
        <RootStack.Screen name="Home" component={Nested} />
      </RootStack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() =>
    expect(navigation.getCurrentRoute()?.name).toBe('Details')
  );

  expect(navigation.getCurrentRoute()?.params).toEqual({ id: '42' });
});

test('keeps ordinary in-app navigation compatible after hydration', async () => {
  const Stack = createStackNavigator();

  const navigation = createNavigationContainerRef<ParamListBase>();

  await render(
    <NavigationContainer ref={navigation} linking={linkingConfig}>
      <Stack.Navigator>
        <Stack.Screen name="Home" component={TestScreen} />
        <Stack.Screen name="Profile" component={TestScreen} />
      </Stack.Navigator>
    </NavigationContainer>
  );

  await waitFor(() => expect(navigation.getCurrentRoute()?.name).toBe('Home'));

  await act(() => {
    navigation.navigate('Profile', { user: 'jane' });
  });

  expect(navigation.getCurrentRoute()).toMatchObject({
    name: 'Profile',
    params: { user: 'jane' },
  });

  await act(() => {
    navigation.goBack();
  });

  expect(navigation.getCurrentRoute()?.name).toBe('Home');
});
