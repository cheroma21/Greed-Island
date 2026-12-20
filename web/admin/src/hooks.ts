import { createContext, useContext, useEffect, useRef, useState } from 'react';
import type { AdminApi } from './api';

export const ApiContext = createContext<AdminApi | null>(null);

export function useApi(): AdminApi {
  const api = useContext(ApiContext);
  if (!api) throw new Error('ApiContext missing');
  return api;
}

export interface Loaded<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Runs `load` whenever `key` changes (or `reload` is called) and exposes the result.
 * `key` must capture everything `load` depends on.
 */
export function useLoad<T>(load: () => Promise<T>, key: string): Loaded<T> {
  const [state, setState] = useState<{ key: string; data?: T; error: string | null }>({
    key: '',
    error: null,
  });
  const [tick, setTick] = useState(0);
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  });
  const fullKey = `${key}#${tick}`;

  useEffect(() => {
    let live = true;
    loadRef.current().then(
      (data) => live && setState({ key: fullKey, data, error: null }),
      (e: unknown) => live && setState((s) => ({ key: fullKey, data: s.data, error: message(e) })),
    );
    return () => {
      live = false;
    };
  }, [fullKey]);

  const sameKey = state.key.startsWith(`${key}#`);
  return {
    data: sameKey ? state.data : undefined,
    error: sameKey ? state.error : null,
    loading: state.key !== fullKey,
    reload: () => setTick((t) => t + 1),
  };
}

/** Wraps an action so its error is shown instead of thrown. */
export function useAction(): {
  busy: boolean;
  error: string | null;
  run: (fn: () => Promise<unknown>) => Promise<boolean>;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError(message(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}
