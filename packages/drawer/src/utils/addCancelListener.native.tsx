import { BackHandler } from 'react-native';

export const addCancelListener = (callback: () => boolean) => {
  const subscription = BackHandler.addEventListener(
    'hardwareBackPress',
    callback
  );

  let removed = false;

  return () => {
    // Make teardown idempotent: a navigation change racing with a status change
    // can run multiple cleanups, but the listener must be detached exactly once
    // and never re-added by a stale cleanup.
    if (removed) {
      return;
    }

    removed = true;
    subscription.remove();
  };
};
