import type { NavigationAction } from '@react-navigation/native';

/**
 * The entry point that reported a native screen removal.
 *
 * - `dismissed`: the native screen was dismissed (gesture / native back) and the
 *   `onDismissed` event was delivered.
 * - `dismissCancelled`: the native dismissal was intercepted because
 *   `preventNativeDismiss` was set and `onNativeDismissCancelled` was delivered.
 * - `headerBack`: the header back button requested a pop from the JS side.
 */
export type RemovalTrigger = 'dismissed' | 'dismissCancelled' | 'headerBack';

/**
 * Lifecycle phase of a coordinated removal request.
 *
 * ```
 * idle ──begin──▶ requested ──action committed──▶ committed ──▶ idle
 *                    │
 *                    └──beforeRemove prevented──▶ confirming
 *                                                     │
 *                          business dispatches the captured action
 *                                                     ▼
 *                                                 committing ──▶ committed ──▶ idle
 *
 * Any live phase can be cancelled (business rejects, gesture cancelled, route
 * unmounts, a newer request supersedes it or the navigator unmounts) and then
 * goes to `cancelled` ──▶ idle.
 * ```
 */
export type RemovalPhase =
  | 'idle'
  | 'requested'
  | 'confirming'
  | 'committing'
  | 'committed'
  | 'cancelled';

export interface RemovalRequestInput {
  /** Key of the route whose `ScreenStackItem` emitted the native event. */
  routeKey: string;
  /** Number of screens the native side attempted to dismiss. */
  dismissCount: number;
  /** Which native entry point produced the request. */
  trigger: RemovalTrigger;
  /** The navigation action that should be dispatched for the request. */
  action: NavigationAction;
}

export interface RemovalSession {
  readonly id: number;
  /**
   * Identity of a single native dismissal attempt.
   * The trigger is intentionally not part of the key: a gesture and the
   * cancellation/dismissal callbacks for the same attempt (or a duplicate
   * delivery of either) must coalesce into one session.
   */
  readonly fingerprint: string;
  readonly routeKey: string;
  readonly dismissCount: number;
  readonly trigger: RemovalTrigger;
  readonly action: NavigationAction;
  phase: RemovalPhase;
}

const LIVE_PHASES: ReadonlySet<RemovalPhase> = new Set<RemovalPhase>([
  'requested',
  'confirming',
  'committing',
]);

const TERMINAL_PHASES: ReadonlySet<RemovalPhase> = new Set<RemovalPhase>([
  'committed',
  'cancelled',
]);

export const isRemovalSessionLive = (phase: RemovalPhase): boolean =>
  LIVE_PHASES.has(phase);

/**
 * Coordinates native-initiated screen removals for a single native-stack
 * navigator.
 *
 * The native stack can report the same dismissal more than once (e.g. the
 * gesture and the prevent-cancellation callback racing, or duplicated events)
 * and a single event may ask to dismiss several screens at once. Without
 * coordination each report dispatches a removal action again, which re-runs
 * the `beforeRemove` checks and invokes the business confirmation callback
 * repeatedly, and can chain-close screens below the one the user interacted
 * with.
 *
 * The machine serializes these reports into cancellable sessions. A repeated
 * report for the same in-flight dismissal shares the session and is not
 * dispatched again, so the business callback runs at most once per dismissal.
 * The session is resolved only after the navigation state reflects the removal
 * (the confirmed action was committed) or is cancelled when the request is
 * rejected/invalidated and the route or navigator unmounts.
 *
 * This class is framework-agnostic: the React view drives it from the native
 * event handlers and reconciles it with the latest navigation state.
 */
export class RemovalStateMachine {
  private readonly sessions = new Map<number, RemovalSession>();

  private activeSessionId: number | null = null;

  private nextSessionId = 1;

  /** The session currently coordinating a dismissal, if any. */
  get activeSession(): RemovalSession | undefined {
    return this.activeSessionId == null
      ? undefined
      : this.sessions.get(this.activeSessionId);
  }

  /** Builds the coalescing identity for a native dismissal attempt. */
  static getFingerprint(input: {
    routeKey: string;
    dismissCount: number;
  }): string {
    return `${input.routeKey}:${input.dismissCount}`;
  }

  /**
   * Registers a native removal request.
   *
   * Returns the session and `shouldDispatch`. When `shouldDispatch` is `false`
   * the request is a duplicate of the live session and the caller must not
   * dispatch its action (and therefore must not re-trigger the business
   * confirmation).
   */
  begin(input: RemovalRequestInput): {
    session: RemovalSession;
    shouldDispatch: boolean;
  } {
    const fingerprint = RemovalStateMachine.getFingerprint(input);
    const active = this.activeSession;

    if (
      active != null &&
      LIVE_PHASES.has(active.phase) &&
      active.fingerprint === fingerprint
    ) {
      return { session: active, shouldDispatch: false };
    }

    if (active != null && LIVE_PHASES.has(active.phase)) {
      // A different removal intent arrived while the previous one is still
      // being coordinated. The previous confirmation can no longer drive the
      // current gesture, so cancel it instead of letting two removals race.
      this.terminate(active, 'cancelled');
    }

    const session: RemovalSession = {
      id: this.nextSessionId++,
      fingerprint,
      routeKey: input.routeKey,
      dismissCount: input.dismissCount,
      trigger: input.trigger,
      action: input.action,
      phase: 'requested',
    };

    this.sessions.set(session.id, session);
    this.activeSessionId = session.id;

    return { session, shouldDispatch: true };
  }

  /**
   * Records the synchronous result of dispatching a session's action.
   *
   * @param sourceRouteRemoved Whether the session's originating route is no
   *   longer present in the navigation state after the dispatch. When `true` the
   *   removal was committed (this covers both the normal success path and a
   *   confirmation dispatched re-entrantly from the `beforeRemove` callback).
   *   When `false` the action was prevented by a `beforeRemove` listener or
   *   was a no-op, so the session waits for the business decision / state
   *   reconciliation.
   */
  settleDispatch(sessionId: number, sourceRouteRemoved: boolean): void {
    const session = this.sessions.get(sessionId);

    if (session == null || session.phase !== 'requested') {
      return;
    }

    if (sourceRouteRemoved) {
      this.terminate(session, 'committed');
    } else {
      session.phase = 'confirming';
    }
  }

  /**
   * Reconciles live sessions with the latest navigation state.
   *
   * A session whose originating route is no longer in the state has been
   * committed: the business confirmed the removal by dispatching the captured
   * action (or the native removal was applied directly). This is the final
   * commit step of the state machine.
   */
  syncState(routeKeys: readonly string[]): void {
    const presentRouteKeys = new Set(routeKeys);

    for (const session of [...this.sessions.values()]) {
      if (!LIVE_PHASES.has(session.phase)) {
        continue;
      }

      if (!presentRouteKeys.has(session.routeKey)) {
        session.phase = 'committing';
        this.terminate(session, 'committed');
      }
    }
  }

  /**
   * Cancels every live session for a route. Called when the route's screen
   * unmounts or the native gesture for it is cancelled.
   */
  cancelRoute(routeKey: string): void {
    for (const session of [...this.sessions.values()]) {
      if (session.routeKey === routeKey && LIVE_PHASES.has(session.phase)) {
        this.terminate(session, 'cancelled');
      }
    }
  }

  /** Cancels all live sessions. Called when the navigator itself unmounts. */
  cancelAll(): void {
    for (const session of [...this.sessions.values()]) {
      if (LIVE_PHASES.has(session.phase)) {
        this.terminate(session, 'cancelled');
      }
    }

    this.activeSessionId = null;
    this.sessions.clear();
  }

  /** Whether a route currently has a removal session waiting to be resolved. */
  hasPendingRemoval(routeKey: string): boolean {
    return [...this.sessions.values()].some(
      (session) =>
        session.routeKey === routeKey && LIVE_PHASES.has(session.phase)
    );
  }

  private terminate(
    session: RemovalSession,
    phase: 'committed' | 'cancelled'
  ): void {
    session.phase = phase;

    if (this.activeSessionId === session.id) {
      this.activeSessionId = null;
    }

    // Terminal sessions only retain the action for the duration of the
    // synchronous dispatch; drop them so long-lived navigators don't accumulate
    // sessions (and their action objects) across every back gesture.
    this.sessions.delete(session.id);
  }
}

/** Type guard kept for consumers that need to inspect session phases. */
export const isTerminalRemovalPhase = (phase: RemovalPhase): boolean =>
  TERMINAL_PHASES.has(phase);
