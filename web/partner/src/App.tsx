import { useEffect, useMemo, useState } from 'react';
import {
  deviceTokenStore,
  PartnerApi,
  SignedOutError,
  slotText,
  spaced,
  type PartnerHome,
} from './api';

export function App() {
  const api = useMemo(() => new PartnerApi(deviceTokenStore()), []);
  const [signedIn, setSignedIn] = useState(api.signedIn);
  const signOut = () => {
    api.signOut();
    setSignedIn(false);
  };
  return signedIn ? (
    <Home api={api} onSignedOut={signOut} />
  ) : (
    <SignIn api={api} onSignedIn={() => setSignedIn(true)} />
  );
}

function SignIn({ api, onSignedIn }: { api: PartnerApi; onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.signIn(email, password);
      onSignedIn();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };
  return (
    <main>
      <h1>Partner Portal</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label>
          Email
          <input
            type="email"
            autoComplete="username"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </label>
        <label>
          Password
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        <button disabled={busy}>Sign in</button>
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </form>
    </main>
  );
}

const RETRY_MS = 5_000;
/** Also refresh this often between codes, so the places-left line stays current. */
const REFRESH_MS = 15_000;

function Home({ api, onSignedOut }: { api: PartnerApi; onSignedOut: () => void }) {
  const [home, setHome] = useState<(PartnerHome & { changesAt: number }) | null>(null);
  const [offline, setOffline] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let wait = RETRY_MS;
      try {
        const h = await api.home();
        if (!live) return;
        const left = h.secondsLeft * 1000;
        setHome({ ...h, changesAt: Date.now() + left });
        setOffline(false);
        wait = Math.min(left + 250, REFRESH_MS);
      } catch (e) {
        if (!live) return;
        if (e instanceof SignedOutError) return onSignedOut();
        setOffline(true);
      }
      timer = setTimeout(() => void load(), wait);
    };
    void load();
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => {
      live = false;
      clearTimeout(timer);
      clearInterval(tick);
    };
    // The callback is recreated by the parent, but signing out is all it ever does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api]);

  if (!home)
    return <main>{offline ? <p className="error">No connection. Retrying…</p> : null}</main>;
  const left = Math.max(0, Math.ceil((home.changesAt - now) / 1000));
  // Never show an out-of-date code: a player typing it would lose an attempt.
  const fresh = left > 0;
  return (
    <main>
      <h1>{home.name}</h1>
      {!home.active && <p>Challenges here are paused. There is no code to show.</p>}
      {home.code && fresh && (
        <>
          <p className="label">Staff code</p>
          <p className="code">{spaced(home.code)}</p>
          <progress
            max={home.periodSeconds}
            value={left}
            aria-label="Time until the code changes"
          />
          <p className="muted">New code in {left} s</p>
        </>
      )}
      {home.code && !fresh && <p>Getting the next code…</p>}
      {offline && (
        <p className="error" role="status">
          No connection. Retrying…
        </p>
      )}
      <dl>
        <dt>This time slot</dt>
        <dd>{slotText(home.slot)}</dd>
        <dt>Finished today</dt>
        <dd>{home.completedToday}</dd>
      </dl>
      <p className="muted">Show the code only once the player has done their part.</p>
      <button className="quiet" onClick={onSignedOut}>
        Sign out
      </button>
    </main>
  );
}
