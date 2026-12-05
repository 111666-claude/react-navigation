import type {
  ParamListBase,
  TabNavigationState,
} from '@react-navigation/native';
import * as React from 'react';

/**
 * Outcome of a tab transition as observed by consumers.
 *
 * - `success`: the transition to the target completed and the target became
 *   the stable focused route. Non-cancellable initialization (committing a
 *   lazy mount, running focus effects) is only allowed after this point.
 * - `cancelled`: the transition was interrupted by a newer navigation (or a
 *   gesture that returned to the origin) before it could settle. No screen is
 *   committed as loaded for the interrupted target.
 * - `failure`: the transition could not run. The previous scene stays stable.
 */
export type TabTransitionOutcome = 'success' | 'cancelled' | 'failure';

export type TabTransitionResult = {
  fromKey: string;
  targetKey: string;
  outcome: TabTransitionOutcome;
  generation: number;
};

export type TabTransitionPhase =
  | { kind: 'idle'; stableKey: string }
  | {
      kind: 'transitioning';
      /** The scene that was stable when the current request started. */
      fromKey: string;
      /** The scene the latest request is heading to. */
      targetKey: string;
      generation: number;
    };

type TransitionState = {
  phase: TabTransitionPhase;
  /**
   * Keys the navigation state has reached as its focused index. A key enters
   * this list when a navigation request targets it, mirroring the legacy
   * `loaded` growth, so already-visited screens keep their mount state and
   * can be paused after the first visit.
   *
   * This list alone does not authorize non-cancellable initialization:
   * `canCommit` additionally requires the scene to be stable (or explicitly
   * preloaded), so a target whose transition is cancelled never runs
   * initialization before it is known to settle.
   */
  loaded: string[];
};

type Action =
  | {
      type: 'REQUEST';
      fromKey: string;
      targetKey: string;
      generation: number;
    }
  | {
      type: 'SETTLE';
      targetKey: string;
      generation: number;
      finished: boolean;
    }
  | { type: 'CANCEL'; generation: number };

function reducer(state: TransitionState, action: Action): TransitionState {
  switch (action.type) {
    case 'REQUEST': {
      // A request targeting the current stable scene while idle is a no-op.
      if (
        state.phase.kind === 'idle' &&
        state.phase.stableKey === action.targetKey
      ) {
        return state;
      }

      // A duplicate request for the exact same in-flight transition.
      if (
        state.phase.kind === 'transitioning' &&
        state.phase.generation === action.generation &&
        state.phase.targetKey === action.targetKey
      ) {
        return state;
      }

      // The origin of a (possibly superseding) request is always the last
      // stable scene, never the target of an interrupted transition.
      const stableKey =
        state.phase.kind === 'idle'
          ? state.phase.stableKey
          : state.phase.fromKey;

      // The navigation state has reached the target index, so it joins the
      // loaded set - matching the legacy growth that preserves visited
      // screens. Initialization authorization is handled separately.
      const loaded = state.loaded.includes(action.targetKey)
        ? state.loaded
        : [...state.loaded, action.targetKey];

      if (stableKey === action.targetKey) {
        // Navigating back to the stable scene cancels the in-flight change.
        return {
          loaded,
          phase: { kind: 'idle', stableKey },
        };
      }

      return {
        loaded,
        phase: {
          kind: 'transitioning',
          fromKey: stableKey,
          targetKey: action.targetKey,
          generation: action.generation,
        },
      };
    }

    case 'SETTLE': {
      // Only the latest generation may settle the machine. Stale settles from
      // interrupted transitions are ignored (their effects were already
      // released by the corresponding CANCEL cleanup).
      if (
        state.phase.kind !== 'transitioning' ||
        state.phase.generation !== action.generation
      ) {
        return state;
      }

      if (!action.finished) {
        // The animation stopped before finishing; restore the origin scene.
        return {
          loaded: state.loaded,
          phase: { kind: 'idle', stableKey: state.phase.fromKey },
        };
      }

      return {
        loaded: state.loaded,
        phase: { kind: 'idle', stableKey: action.targetKey },
      };
    }

    case 'CANCEL': {
      if (
        state.phase.kind !== 'transitioning' ||
        state.phase.generation !== action.generation
      ) {
        return state;
      }

      // Restore the scene that was stable before the cancelled transition.
      return {
        loaded: state.loaded,
        phase: { kind: 'idle', stableKey: state.phase.fromKey },
      };
    }
  }
}

export type TabTransitionStatus = {
  phase: TabTransitionPhase;
  loaded: readonly string[];
  /** Keys participating in the active transition (empty when idle). */
  transitionRouteKeys: ReadonlySet<string>;
  /** Whether the route is the scene losing focus in the active transition. */
  isUnloading: (routeKey: string) => boolean;
  /**
   * Whether the route is allowed to run non-cancellable initialization.
   * A route targeted by an in-flight transition does not qualify until it
   * settles; preloaded and already-committed routes always do.
   */
  canCommit: (routeKey: string) => boolean;
};

export type TabTransitionHandle = {
  /**
   * Resolves `true` when the transition finishes naturally, `false` when it
   * is stopped before finishing (including via `cancel`).
   */
  finished: Promise<boolean>;
  /**
   * Stops the transition and releases every resource it owns (animations,
   * timers, subscriptions). Safe to call once; later calls are no-ops.
   */
  cancel: () => void;
};

type RunTransition = (request: {
  fromKey: string;
  targetKey: string;
  generation: number;
}) => TabTransitionHandle;

type Options = {
  state: TabNavigationState<ParamListBase>;
  preloadedRouteKeys: readonly string[];
  /**
   * Runs the transition side effects for a request (starts the animation,
   * emits transition events). The returned handle's promise resolves `true`
   * when the transition finished naturally.
   *
   * When a request is superseded, the state machine calls `cancel` on its
   * handle and ignores its result - only the latest request can settle the
   * machine, and no animation, timer or listener outlives the transition.
   */
  runTransition: RunTransition;
  /**
   * Observable, exactly-once outcome per transition request. Never fires
   * after the owning component unmounts.
   */
  onOutcome?: (result: TabTransitionResult) => void;
};

/**
 * Single state chain for tab focus, mounting, transition and target index.
 *
 * The navigation state's `index` is treated as a *request* while a transition
 * is in flight. A target only becomes the stable scene once its transition
 * settles successfully - until then lazy content is not committed, focus
 * events stay with the origin scene and unloading screens are flagged so they
 * stop receiving focus events.
 */
export function useTabTransitionState({
  state,
  preloadedRouteKeys,
  runTransition,
  onOutcome,
}: Options): TabTransitionStatus {
  const focusedRoute = state.routes[state.index];

  if (focusedRoute == null) {
    throw new Error(`Couldn't find a route at index ${state.index}.`);
  }

  const focusedRouteKey = focusedRoute.key;

  const [transition, dispatch] = React.useReducer(reducer, undefined, () => ({
    phase: { kind: 'idle' as const, stableKey: focusedRouteKey },
    loaded: [focusedRouteKey],
  }));

  const generationRef = React.useRef(0);
  const mountedRef = React.useRef(true);
  const runTransitionRef = React.useRef(runTransition);
  const onOutcomeRef = React.useRef(onOutcome);
  // Last key for which a request was dispatched.
  const lastRequestedKeyRef = React.useRef(focusedRouteKey);
  // Last stable scene; mirrors the reducer's idle `stableKey`.
  const stableKeyRef = React.useRef(focusedRouteKey);

  React.useInsertionEffect(() => {
    runTransitionRef.current = runTransition;
    onOutcomeRef.current = onOutcome;
  });

  React.useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
    };
  }, []);

  React.useEffect(() => {
    if (lastRequestedKeyRef.current === focusedRouteKey) {
      return;
    }

    const fromKey = stableKeyRef.current;

    lastRequestedKeyRef.current = focusedRouteKey;

    // Navigating back to the scene that is already stable (e.g. a swipe that
    // snaps back) must not start a new transition - it only cancels the
    // in-flight one via the cleanup below.
    if (fromKey === focusedRouteKey) {
      dispatch({
        type: 'REQUEST',
        fromKey,
        targetKey: focusedRouteKey,
        generation: generationRef.current,
      });

      return;
    }

    const generation = generationRef.current + 1;
    generationRef.current = generation;

    dispatch({
      type: 'REQUEST',
      fromKey,
      targetKey: focusedRouteKey,
      generation,
    });

    let settled = false;

    const handle = runTransitionRef.current({
      fromKey,
      targetKey: focusedRouteKey,
      generation,
    });

    const finish = (finished: boolean) => {
      if (!mountedRef.current || settled) {
        return;
      }

      settled = true;

      // A newer request superseded this one. Its cleanup already reported the
      // cancellation, so a late settle must not emit another outcome nor move
      // the stable scene (the reducer independently rejects the stale action).
      if (generationRef.current !== generation) {
        return;
      }

      if (finished) {
        stableKeyRef.current = focusedRouteKey;
      }

      dispatch({
        type: 'SETTLE',
        targetKey: focusedRouteKey,
        generation,
        finished,
      });

      onOutcomeRef.current?.({
        fromKey,
        targetKey: focusedRouteKey,
        outcome: finished ? 'success' : 'failure',
        generation,
      });
    };

    handle.finished.then(finish).catch(() => finish(false));

    return () => {
      // Deterministically release the animation, timers and listeners owned
      // by this transition before it is superseded or unmounted.
      handle.cancel();

      // A newer request superseded this one, or the component unmounted.
      // The interrupted transition is observable as `cancelled`; nothing is
      // committed for the target and every resource it owned is released.
      if (mountedRef.current && !settled) {
        dispatch({ type: 'CANCEL', generation });
        onOutcomeRef.current?.({
          fromKey,
          targetKey: focusedRouteKey,
          outcome: 'cancelled',
          generation,
        });
      }
    };
  }, [focusedRouteKey]);

  const transitionRouteKeys = React.useMemo(() => {
    if (transition.phase.kind !== 'transitioning') {
      return new Set<string>();
    }

    return new Set([transition.phase.fromKey, transition.phase.targetKey]);
  }, [transition.phase]);

  const isUnloading = React.useCallback(
    (routeKey: string) =>
      transition.phase.kind === 'transitioning' &&
      transition.phase.fromKey === routeKey,
    [transition.phase]
  );

  /**
   * Whether the route is allowed to run non-cancellable initialization.
   * Only the currently stable scene and explicitly preloaded routes qualify.
   * A route targeted by an in-flight transition does not qualify until it
   * settles, even if it already appears in `loaded`.
   */
  const canCommit = React.useCallback(
    (routeKey: string) => {
      if (preloadedRouteKeys.includes(routeKey)) {
        return true;
      }

      if (transition.phase.kind === 'idle') {
        return transition.phase.stableKey === routeKey;
      }

      // While transitioning, the origin stays committed (it is still the
      // stable scene until the target settles); the target does not.
      return transition.phase.fromKey === routeKey;
    },
    [transition.phase, preloadedRouteKeys]
  );

  return React.useMemo(
    () => ({
      phase: transition.phase,
      loaded: transition.loaded,
      transitionRouteKeys,
      isUnloading,
      canCommit,
    }),
    [
      transition.phase,
      transition.loaded,
      transitionRouteKeys,
      isUnloading,
      canCommit,
    ]
  );
}
