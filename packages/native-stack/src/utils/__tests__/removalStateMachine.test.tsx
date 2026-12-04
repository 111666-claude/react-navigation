import { describe, expect, test } from '@jest/globals';
import type { NavigationAction } from '@react-navigation/native';

import { RemovalStateMachine } from '../removalStateMachine';

const action = (type: string): NavigationAction => ({ type });

describe('RemovalStateMachine', () => {
  test('dispatches the first request and coalesces duplicates', () => {
    const machine = new RemovalStateMachine();
    const input = {
      routeKey: 'route-c',
      dismissCount: 2,
      trigger: 'dismissCancelled' as const,
      action: action('DISMISS'),
    };

    const first = machine.begin(input);
    expect(first.shouldDispatch).toBe(true);
    expect(first.session.phase).toBe('requested');
    expect(machine.activeSession?.id).toBe(first.session.id);

    const duplicate = machine.begin({ ...input, trigger: 'dismissed' });
    expect(duplicate.shouldDispatch).toBe(false);
    expect(duplicate.session.id).toBe(first.session.id);

    // A different count is a different dismissal attempt.
    const otherCount = machine.begin({ ...input, dismissCount: 1 });
    expect(otherCount.shouldDispatch).toBe(true);
    expect(otherCount.session.id).not.toBe(first.session.id);
    expect(first.session.phase).toBe('cancelled');
  });

  test('moves a blocked dispatch into confirming and commits on state reconciliation', () => {
    const machine = new RemovalStateMachine();

    const { session } = machine.begin({
      routeKey: 'route-b',
      dismissCount: 1,
      trigger: 'dismissCancelled',
      action: action('DISMISS'),
    });

    machine.settleDispatch(session.id, false);
    expect(session.phase).toBe('confirming');
    expect(machine.hasPendingRemoval('route-b')).toBe(true);

    // The business confirms via the captured action; the route leaves state.
    machine.syncState(['route-a']);

    expect(session.phase).toBe('committed');
    expect(machine.activeSession).toBeUndefined();
    expect(machine.hasPendingRemoval('route-b')).toBe(false);
  });

  test('commits synchronously when the dispatch changes state', () => {
    const machine = new RemovalStateMachine();

    const { session } = machine.begin({
      routeKey: 'route-c',
      dismissCount: 1,
      trigger: 'dismissed',
      action: action('DISMISS'),
    });

    machine.settleDispatch(session.id, true);

    expect(session.phase).toBe('committed');
    expect(machine.activeSession).toBeUndefined();
  });

  test('cancels pending sessions for a route and all sessions on teardown', () => {
    const machine = new RemovalStateMachine();

    const first = machine.begin({
      routeKey: 'route-b',
      dismissCount: 2,
      trigger: 'dismissCancelled',
      action: action('DISMISS'),
    });
    machine.settleDispatch(first.session.id, false);

    const second = machine.begin({
      routeKey: 'route-d',
      dismissCount: 1,
      trigger: 'headerBack',
      action: action('POP'),
    });
    machine.settleDispatch(second.session.id, false);

    machine.cancelRoute('route-b');
    expect(first.session.phase).toBe('cancelled');
    expect(machine.hasPendingRemoval('route-b')).toBe(false);
    expect(machine.hasPendingRemoval('route-d')).toBe(true);

    machine.cancelAll();
    expect(second.session.phase).toBe('cancelled');
    expect(machine.activeSession).toBeUndefined();
  });

  test('ignores settlement for unknown or already terminal sessions', () => {
    const machine = new RemovalStateMachine();

    expect(() => machine.settleDispatch(999, true)).not.toThrow();

    const { session } = machine.begin({
      routeKey: 'route-a',
      dismissCount: 1,
      trigger: 'dismissed',
      action: action('POP'),
    });
    machine.settleDispatch(session.id, true);
    expect(() => machine.settleDispatch(session.id, false)).not.toThrow();
  });
});
