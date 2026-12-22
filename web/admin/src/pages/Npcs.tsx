import { useState } from 'react';
import type { Npc, NpcInput, Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

// Obviously fake placeholder content.
const BLANK: NpcInput = {
  name: 'Test Character',
  greeting: '',
  lat: 30.45,
  lng: -91.18,
  radiusM: 40,
  persona: 'A placeholder persona.',
  hints: [],
  dailyTurnLimit: 10,
  model: null,
  gift: null,
  active: false,
};

export function NpcsPage({ season }: { season: Season }) {
  const api = useApi();
  const rows = useLoad(() => api.npcs(season.id), season.id);
  const [editing, setEditing] = useState<Npc | null>(null);
  const [reading, setReading] = useState<Npc | null>(null);
  const action = useAction();

  return (
    <section className="content-section">
      <h2>Characters</h2>
      <p className="muted">
        AI characters players can talk to in person. The persona and hints are secret and are the
        only things the character knows. Replies that name a Key card or challenge missing from its
        own sheet are held back. Used today: {(rows.data?.tokensToday ?? 0).toLocaleString()} tokens
        (the npcDailyTokens setting is the ceiling).
      </p>
      {rows.error && <p className="error">{rows.error}</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Active</th>
            <th>Hints</th>
            <th>Gift</th>
            <th>Turns today</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(rows.data?.npcs ?? []).map((n) => (
            <tr key={n.id} className={n.id === editing?.id ? 'editing' : ''}>
              <td>{n.name}</td>
              <td>{n.active ? 'yes' : 'no'}</td>
              <td>{n.hints.length}</td>
              <td>{n.gift ? 'yes' : ''}</td>
              <td>{n.turnsToday}</td>
              <td>
                <button onClick={() => setEditing(n)}>Edit</button>
                <button onClick={() => setReading(n)}>Transcripts</button>
                <button
                  disabled={action.busy}
                  onClick={() => {
                    if (!confirm(`Delete ${n.name} and all its transcripts?`)) return;
                    void action
                      .run(() => api.deleteNpc(n.id))
                      .then((ok) => {
                        if (!ok) return;
                        if (editing?.id === n.id) setEditing(null);
                        if (reading?.id === n.id) setReading(null);
                        rows.reload();
                      });
                  }}
                >
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {action.error && <p className="error">{action.error}</p>}
      <NpcForm
        key={editing?.id ?? 'new'}
        season={season}
        npc={editing}
        onDone={() => {
          setEditing(null);
          rows.reload();
        }}
      />
      {editing && <TestChat key={`test-${editing.id}`} npc={editing} />}
      {reading && <Transcripts key={`log-${reading.id}`} npc={reading} />}
    </section>
  );
}

function NpcForm({ season, npc, onDone }: { season: Season; npc: Npc | null; onDone: () => void }) {
  const api = useApi();
  const cards = useLoad(() => api.cards(season.id), season.id);
  const [n, setN] = useState<NpcInput>(npc ?? BLANK);
  const [hints, setHints] = useState((npc ?? BLANK).hints.join('\n'));
  const action = useAction();
  const set = (patch: Partial<NpcInput>) => setN((old) => ({ ...old, ...patch }));
  const number = (field: 'lat' | 'lng' | 'radiusM' | 'dailyTurnLimit', label: string) => (
    <label>
      {label}
      <input
        type="number"
        step="any"
        value={n[field]}
        onChange={(e) => set({ [field]: Number(e.target.value) })}
        required
      />
    </label>
  );
  const save = () =>
    action
      .run(() => {
        const { name, greeting, lat, lng, radiusM, persona, dailyTurnLimit } = n;
        const { model, gift, active } = n;
        return api.saveNpc({
          ...(npc ? { id: npc.id } : { seasonId: season.id }),
          ...{ name, greeting, lat, lng, radiusM, persona, dailyTurnLimit, model, gift, active },
          hints: hints
            .split('\n')
            .map((h) => h.trim())
            .filter(Boolean),
        });
      })
      .then((ok) => ok && onDone());

  return (
    <form
      className="card-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3>{npc ? `Edit ${npc.name}` : 'New character'}</h3>
      <label>
        Name
        <input value={n.name} onChange={(e) => set({ name: e.target.value })} required />
      </label>
      {number('lat', 'Latitude')}
      {number('lng', 'Longitude')}
      {number('radiusM', 'Talking distance (m)')}
      {number('dailyTurnLimit', 'Messages per player per day')}
      <label>
        Model (blank for the default)
        <input
          value={n.model ?? ''}
          onChange={(e) => set({ model: e.target.value.trim() || null })}
        />
      </label>
      <label className="wide">
        Greeting (players see this before talking)
        <input value={n.greeting} onChange={(e) => set({ greeting: e.target.value })} />
      </label>
      <label className="wide">
        Persona: who they are and how they speak
        <textarea
          rows={5}
          value={n.persona}
          onChange={(e) => set({ persona: e.target.value })}
          required
        />
      </label>
      <label className="wide">
        Hints: one per line, everything they know
        <textarea rows={8} value={hints} onChange={(e) => setHints(e.target.value)} />
      </label>
      <label>
        Gift (a Common, once per player)
        <select
          value={n.gift?.cardId ?? ''}
          onChange={(e) =>
            set({
              gift: e.target.value
                ? { qty: n.gift?.qty ?? 1, when: n.gift?.when ?? '', cardId: e.target.value }
                : null,
            })
          }
        >
          <option value="">none</option>
          {(cards.data ?? [])
            .filter((c) => c.kind !== 'key')
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
      {n.gift && (
        <>
          <label>
            Quantity
            <input
              type="number"
              min={1}
              max={20}
              value={n.gift.qty}
              onChange={(e) => n.gift && set({ gift: { ...n.gift, qty: Number(e.target.value) } })}
            />
          </label>
          <label className="wide">
            Give it when
            <input
              value={n.gift.when}
              onChange={(e) => n.gift && set({ gift: { ...n.gift, when: e.target.value } })}
              required
            />
          </label>
        </>
      )}
      <label className="wide">
        <span>
          <input
            type="checkbox"
            checked={n.active}
            onChange={(e) => set({ active: e.target.checked })}
          />{' '}
          Active: players nearby can talk to them
        </span>
      </label>
      <div className="actions">
        <button disabled={action.busy}>{npc ? 'Save' : 'Create'}</button>
        {npc && (
          <button type="button" onClick={onDone}>
            Close
          </button>
        )}
      </div>
      {action.error && <p className="error">{action.error}</p>}
    </form>
  );
}

function TestChat({ npc }: { npc: Npc }) {
  const api = useApi();
  const [message, setMessage] = useState('');
  const [log, setLog] = useState<{ said: string; reply: string; note: string }[]>([]);
  const action = useAction();
  const send = () => {
    const said = message;
    return action
      .run(async () => {
        const r = await api.testNpc(npc.id, said);
        const note = [r.outcome !== 'ok' && r.outcome, r.wouldGift && 'would give the gift'];
        setLog((l) => [...l, { said, reply: r.reply, note: note.filter(Boolean).join(', ') }]);
      })
      .then((ok) => ok && setMessage(''));
  };
  return (
    <div className="detail">
      <h3>Try talking to {npc.name}</h3>
      <p className="muted">
        Uses the saved version, works from anywhere, and gives nothing. Each message stands alone:
        the character doesn&apos;t remember the last one here.
      </p>
      {log.map((t, i) => (
        <p key={i}>
          <strong>You:</strong> {t.said}
          <br />
          <strong>{npc.name}:</strong> {t.reply} {t.note && <em>({t.note})</em>}
        </p>
      ))}
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <input
          aria-label="Message"
          value={message}
          maxLength={300}
          onChange={(e) => setMessage(e.target.value)}
          required
        />
        <button disabled={action.busy}>{action.busy ? 'Waiting…' : 'Say'}</button>
      </form>
      {action.error && <p className="error">{action.error}</p>}
    </div>
  );
}

function Transcripts({ npc }: { npc: Npc }) {
  const api = useApi();
  const [before, setBefore] = useState<string | undefined>();
  const turns = useLoad(() => api.npcTurns(npc.id, before), `${npc.id}/${before ?? ''}`);
  const oldest = turns.data?.at(-1)?.ts;
  return (
    <div className="detail">
      <h3>Transcripts: {npc.name}</h3>
      {turns.error && <p className="error">{turns.error}</p>}
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Player</th>
            <th>Said</th>
            <th>Reply</th>
            <th>Result</th>
            <th>Tokens</th>
          </tr>
        </thead>
        <tbody>
          {(turns.data ?? []).map((t) => (
            <tr key={t.id}>
              <td>{new Date(t.ts).toLocaleString()}</td>
              <td>{t.player ?? 'Game Master test'}</td>
              <td>{t.said}</td>
              <td>{t.reply}</td>
              <td>
                {t.outcome}
                {t.gifted && ', gift given'}
              </td>
              <td>{t.tokens}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {before && <button onClick={() => setBefore(undefined)}>Newest</button>}
      {oldest && turns.data?.length === 50 && (
        <button onClick={() => setBefore(oldest)}>Older</button>
      )}
    </div>
  );
}
