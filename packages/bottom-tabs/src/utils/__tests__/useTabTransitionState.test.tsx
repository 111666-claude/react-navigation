import { afterEach, expect, jest, test } from '@jest/globals';
import type {
  ParamListBase,
  TabNavigationState,
} from '@react-navigation/native';
import { act, render } from '@testing-library/react-native';

import {
  type TabTransitionResult,
  type TabTransitionStatus,
  useTabTransitionState,
} from '../useTabTransitionState';

jest.useFakeTimers();

afterEach(() => {
  jest.restoreAllMocks();
});

const createState = (
  routeKeys: string[],
  index = 0,
  preloadedRouteKeys: string[] = []
): TabNavigationState<ParamListBase> => ({
  key: 'tab-1',
  index,
  routeNames: routeKeys,
  routes: routeKeys.map((key) => ({ key, name: key })),
  history: routeKeys.map((key) => ({ type: 'route' as const, key })),
  preloadedRouteKeys,
  type: 'tab',
  stale: false,
});

type RunnerRequest = {
  fromKey: string;
  targetKey: string;
  generation: number;
};

function createControlledRunner() {
  const pending = new Map<
    number,
    {
      resolve: (finished: boolean) => void;
      reject: (error: Error) => void;
      cancel: () => void;
    }
  >();

  const calls: RunnerRequest[] = [];
  const cancellations: number[] = [];

  const runTransition = (request: RunnerRequest) => {
    const entry = {
      resolve: (_finished: boolean) => {},
      reject: (_error: Error) => {},
      cancel: () => {},
    };

    const finished = new Promise<boolean>((resolve, reject) => {
      entry.resolve = resolve;
      entry.reject = reject;
      entry.cancel = () => {
        cancellations.push(request.generation);
        resolve(false);
      };
    });

    calls.push(request);
    pending.set(request.generation, entry);

    return { finished, cancel: entry.cancel };
  };

  return {
    calls,
    cancellations,
    pending,
    runTransition,
    settle(generation: number, finished: boolean) {
      pending.get(generation)?.resolve(finished);
      pending.delete(generation);
    },
    fail(generation: number, error = new Error('boom')) {
      pending.get(generation)?.reject(error);
      pending.delete(generation);
    },
  };
}

async function renderHarnessAsync(
  initialState: TabNavigationState<ParamListBase>
) {
  const runner = createControlledRunner();
  const outcomes: TabTransitionResult[] = [];
  const statuses: TabTransitionStatus[] = [];

  function Harness({ state }: { state: TabNavigationState<ParamListBase> }) {
    const transition = useTabTransitionState({
      state,
      preloadedRouteKeys: state.preloadedRouteKeys,
      runTransition: runner.runTransition,
      onOutcome: (result) => outcomes.push(result),
    });

    statuses.push(transition);

    return null;
  }

  const root = await render(<Harness state={initialState} />);

  return {
    runner,
    outcomes,
    rerender(state: TabNavigationState<ParamListBase>) {
      root.rerender(<Harness state={state} />);
    },
    get latest(): TabTransitionStatus {
      const status = statuses[statuses.length - 1];

      if (status == null) {
        throw new Error('Harness has not rendered yet');
      }

      return status;
    },
  };
}

test('commits the target as stable only after a successful transition', async () => {
  const harness = await renderHarnessAsync(createState(['a', 'b'], 0));

  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'a' });
  expect(harness.latest.canCommit('a')).toBe(true);
  expect(harness.latest.canCommit('b')).toBe(false);

  await act(() => harness.rerender(createState(['a', 'b'], 1)));

  // While the transition is in flight, the target is not committable and the
  // origin remains the stable, committed scene.
  expect(harness.latest.phase.kind).toBe('transitioning');
  expect(harness.latest.canCommit('b')).toBe(false);
  expect(harness.latest.canCommit('a')).toBe(true);
  expect(harness.latest.isUnloading('a')).toBe(true);
  expect(harness.latest.transitionRouteKeys).toEqual(new Set(['a', 'b']));

  await act(() => harness.runner.settle(1, true));

  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'b' });
  expect(harness.latest.canCommit('b')).toBe(true);
  expect(harness.latest.isUnloading('a')).toBe(false);
  expect(harness.outcomes).toEqual([
    {
      fromKey: 'a',
      targetKey: 'b',
      outcome: 'success',
      generation: 1,
    },
  ]);
});

test('reports failure and restores the origin when the transition does not finish', async () => {
  const harness = await renderHarnessAsync(createState(['a', 'b'], 0));

  await act(() => harness.rerender(createState(['a', 'b'], 1)));
  await act(() => harness.runner.settle(1, false));

  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'a' });
  expect(harness.latest.canCommit('b')).toBe(false);
  expect(harness.outcomes[0]?.outcome).toBe('failure');
});

test('surfaces a rejected transition as a failure without throwing', async () => {
  const harness = await renderHarnessAsync(createState(['a', 'b'], 0));

  await act(() => harness.rerender(createState(['a', 'b'], 1)));
  await act(() => harness.runner.fail(1));

  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'a' });
  expect(harness.outcomes[0]?.outcome).toBe('failure');
});

test('cancels an in-flight transition and restores the stable scene on rapid switching', async () => {
  const harness = await renderHarnessAsync(createState(['a', 'b', 'c'], 0));

  // Request a -> b, then immediately b -> c before the first transition settles.
  await act(() => harness.rerender(createState(['a', 'b', 'c'], 1)));
  await act(() => harness.rerender(createState(['a', 'b', 'c'], 2)));

  expect(harness.runner.calls).toHaveLength(2);
  expect(harness.latest.phase).toMatchObject({
    kind: 'transitioning',
    fromKey: 'a',
    targetKey: 'c',
    generation: 2,
  });

  // The interrupted a -> b transition reports exactly one cancellation.
  const cancelled = harness.outcomes.filter((o) => o.outcome === 'cancelled');
  expect(cancelled).toEqual([
    { fromKey: 'a', targetKey: 'b', outcome: 'cancelled', generation: 1 },
  ]);

  // Its resources are released through the handle's cancel function, so the
  // caller can confirm teardown rather than relying on garbage collection.
  expect(harness.runner.cancellations).toEqual([1]);

  // Settling the stale generation must not move the state machine.
  await act(() => harness.runner.settle(1, true));
  expect(harness.latest.phase).toMatchObject({
    kind: 'transitioning',
    generation: 2,
  });

  // The latest transition settling successfully commits only c.
  await act(() => harness.runner.settle(2, true));
  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'c' });
  expect(harness.outcomes.map((o) => o.outcome)).toEqual([
    'cancelled',
    'success',
  ]);
});

test('navigating back to the stable scene cancels without committing the target', async () => {
  const harness = await renderHarnessAsync(createState(['a', 'b'], 0));

  await act(() => harness.rerender(createState(['a', 'b'], 1)));
  // Swipe back / quick re-select returns focus to the origin.
  await act(() => harness.rerender(createState(['a', 'b'], 0)));

  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'a' });
  expect(harness.latest.canCommit('b')).toBe(false);
  expect(harness.outcomes.map((o) => o.outcome)).toContain('cancelled');
  // Returning to the stable scene must not start a second transition.
  expect(harness.runner.calls).toHaveLength(1);
  expect(harness.runner.calls[0]).toMatchObject({
    fromKey: 'a',
    targetKey: 'b',
  });
});

test('preloaded routes are committable while a transition is in flight', async () => {
  const harness = await renderHarnessAsync(
    createState(['a', 'b', 'c'], 0, ['c'])
  );

  await act(() => harness.rerender(createState(['a', 'b', 'c'], 1, ['c'])));

  expect(harness.latest.canCommit('c')).toBe(true);
  expect(harness.latest.canCommit('b')).toBe(false);
});

test('does not accumulate transition generations across repeated runs', async () => {
  const harness = await renderHarnessAsync(createState(['a', 'b'], 0));

  for (let i = 0; i < 5; i += 1) {
    await act(() => harness.rerender(createState(['a', 'b'], 1)));
    await act(() => harness.runner.settle(i * 2 + 1, true));
    await act(() => harness.rerender(createState(['a', 'b'], 0)));
    await act(() => harness.runner.settle(i * 2 + 2, true));
  }

  expect(harness.latest.phase).toEqual({ kind: 'idle', stableKey: 'a' });
  // Each request produces exactly one runner call - no leaked subscriptions
  // or duplicated work.
  expect(harness.runner.calls).toHaveLength(10);
  expect(harness.runner.pending.size).toBe(0);
});
