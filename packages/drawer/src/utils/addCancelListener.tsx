export const addCancelListener = (callback: () => boolean) => {
  const handleEscape = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      callback();
    }
  };

  document?.body?.addEventListener?.('keyup', handleEscape);

  let removed = false;

  return () => {
    // Idempotent teardown so racing navigation/status changes can't detach the
    // same listener twice or leave a stale one behind.
    if (removed) {
      return;
    }

    removed = true;
    document?.body?.removeEventListener?.('keyup', handleEscape);
  };
};
