import { useMemo, useState } from 'react';
import { AdminApi, sessionTokenStore, type Season } from './api';
import { ApiContext, useAction, useApi, useLoad } from './hooks';
import { CardsPage } from './pages/Cards';
import { ChallengesPage } from './pages/Challenges';
import { EventsPage, MonstersPage, WorldPage } from './pages/Content';
import { FinalePage } from './pages/Finale';
import { LedgerPage } from './pages/Ledger';
import { NpcsPage } from './pages/Npcs';
import { PartnersPage } from './pages/Partners';
import { PlayersPage } from './pages/Players';
import { QuizPage } from './pages/Quiz';
import { ReportsPage } from './pages/Reports';
import { SeasonsPage } from './pages/Seasons';
import { SettingsPage } from './pages/Settings';

const TABS = [
  'seasons',
  'cards',
  'challenges',
  'monsters',
  'world',
  'events',
  'npcs',
  'partners',
  'quiz',
  'finale',
  'settings',
  'players',
  'reports',
  'ledger',
] as const;
type Tab = (typeof TABS)[number];

export function App() {
  const api = useMemo(() => new AdminApi(sessionTokenStore()), []);
  const [signedIn, setSignedIn] = useState(api.signedIn);

  return (
    <ApiContext.Provider value={api}>
      {signedIn ? (
        <Console
          onSignOut={() => {
            api.logout();
            setSignedIn(false);
          }}
        />
      ) : (
        <Login onSignedIn={() => setSignedIn(true)} api={api} />
      )}
    </ApiContext.Provider>
  );
}

function Login({ api, onSignedIn }: { api: AdminApi; onSignedIn: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const action = useAction();
  return (
    <main className="login">
      <h1>Game Master sign-in</h1>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void action.run(() => api.login(email, password)).then((ok) => ok && onSignedIn());
        }}
      >
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </label>
        <button disabled={action.busy}>Sign in</button>
        {action.error && <p className="error">{action.error}</p>}
      </form>
    </main>
  );
}

function Console({ onSignOut }: { onSignOut: () => void }) {
  const [tab, setTab] = useState<Tab>('seasons');
  const [seasonId, setSeasonId] = useState<string>('');
  const api = useApi();
  const seasons = useLoad(() => api.seasons(), 'seasons');
  const list = seasons.data ?? [];
  const selected = list.find((s) => s.id === seasonId) ?? list.find(isCurrent) ?? list[0];

  return (
    <div className="console">
      <header>
        <strong>Greed Island · Game Master</strong>
        <nav>
          {TABS.map((t) => (
            <button key={t} className={t === tab ? 'active' : ''} onClick={() => setTab(t)}>
              {t[0]?.toUpperCase() + t.slice(1)}
            </button>
          ))}
        </nav>
        <label className="season-pick">
          Season
          <select value={selected?.id ?? ''} onChange={(e) => setSeasonId(e.target.value)}>
            {list.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} ({s.status})
              </option>
            ))}
          </select>
        </label>
        <button onClick={onSignOut}>Sign out</button>
      </header>
      {seasons.error && <p className="error">{seasons.error}</p>}
      <main>
        {tab === 'seasons' && <SeasonsPage seasons={list} onChange={seasons.reload} />}
        {tab === 'reports' && <ReportsPage />}
        {tab === 'partners' && <PartnersPage />}
        {tab !== 'seasons' && tab !== 'reports' && tab !== 'partners' && !selected && (
          <p>Create a season first.</p>
        )}
        {tab === 'cards' && selected && <CardsPage key={selected.id} season={selected} />}
        {tab === 'challenges' && selected && <ChallengesPage key={selected.id} season={selected} />}
        {tab === 'monsters' && selected && <MonstersPage key={selected.id} season={selected} />}
        {tab === 'world' && selected && <WorldPage key={selected.id} season={selected} />}
        {tab === 'events' && selected && <EventsPage key={selected.id} season={selected} />}
        {tab === 'npcs' && selected && <NpcsPage key={selected.id} season={selected} />}
        {tab === 'quiz' && selected && <QuizPage key={selected.id} season={selected} />}
        {tab === 'finale' && selected && <FinalePage key={selected.id} season={selected} />}
        {tab === 'settings' && selected && <SettingsPage key={selected.id} season={selected} />}
        {tab === 'players' && selected && <PlayersPage key={selected.id} season={selected} />}
        {tab === 'ledger' && selected && <LedgerPage key={selected.id} season={selected} />}
      </main>
    </div>
  );
}

function isCurrent(s: Season): boolean {
  return s.status === 'live' || s.status === 'post_win';
}
