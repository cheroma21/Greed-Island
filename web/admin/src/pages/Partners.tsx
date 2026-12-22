import { useState } from 'react';
import type { Partner } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

// Obviously fake placeholder content.
const TEMPLATE = {
  name: 'Test Partner',
  kind: 'nonprofit',
  lat: 30.45,
  lng: -91.18,
  radiusM: 60,
  slotMinutes: 60,
  slotCapacity: 10,
  active: true,
};

export function PartnersPage() {
  const api = useApi();
  const rows = useLoad(() => api.partners(), 'partners');
  const blank = JSON.stringify(TEMPLATE, null, 2);
  const [text, setText] = useState(blank);
  const [editing, setEditing] = useState<Partner | null>(null);
  const [newSecret, setNewSecret] = useState(false);
  const action = useAction();

  const reset = () => {
    setText(blank);
    setEditing(null);
    setNewSecret(false);
  };
  const save = () =>
    action.run(async () => {
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new Error('not valid JSON');
      }
      if (editing) input = { ...input, id: editing.id, newSecret };
      await api.savePartner(input);
      reset();
      rows.reload();
    });

  return (
    <section className="content-section">
      <h2>Partners</h2>
      <p className="muted">
        Partners are shared by every season. Set a challenge&apos;s partnerId to host it here:
        players then need the staff code from the Partner Portal, which changes every minute. Active
        nonprofit sites are PvP safe zones. slotCapacity limits how many players are hosted per
        slotMinutes (null for no limit).
      </p>
      {rows.error && <p className="error">{rows.error}</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Kind</th>
            <th>Hosting</th>
            <th>This slot</th>
            <th>Challenges</th>
            <th>Portal login</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(rows.data ?? []).map((p) => (
            <tr key={p.id} className={p.id === editing?.id ? 'editing' : ''}>
              <td>{p.name}</td>
              <td>{p.kind}</td>
              <td>{p.active ? 'yes' : 'paused'}</td>
              <td>
                {p.slotUsed}
                {p.slotCapacity !== null && ` / ${p.slotCapacity}`}
              </td>
              <td>{p.challengeCount}</td>
              <td>{p.loginEmail ?? 'none'}</td>
              <td>
                <button
                  onClick={() => {
                    setEditing(p);
                    const { name, kind, lat, lng, radiusM, slotMinutes, slotCapacity, active } = p;
                    setText(
                      JSON.stringify(
                        { name, kind, lat, lng, radiusM, slotMinutes, slotCapacity, active },
                        null,
                        2,
                      ),
                    );
                  }}
                >
                  Edit
                </button>
                <button
                  disabled={action.busy}
                  onClick={() => {
                    if (!confirm(`Delete ${p.name} and its portal login?`)) return;
                    void action
                      .run(() => api.deletePartner(p.id))
                      .then((ok) => ok && rows.reload());
                  }}
                >
                  Delete
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="wide">
          {editing ? `Edit ${editing.name}` : 'New'} (JSON)
          <textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        {editing && (
          <label>
            <input
              type="checkbox"
              checked={newSecret}
              onChange={(e) => setNewSecret(e.target.checked)}
            />
            Replace the code secret (current codes stop working at once)
          </label>
        )}
        <div className="actions">
          <button disabled={action.busy}>{editing ? 'Save' : 'Create'}</button>
          {editing && (
            <button type="button" onClick={reset}>
              Cancel
            </button>
          )}
        </div>
        {action.error && <p className="error">{action.error}</p>}
      </form>
      {editing && <LoginForm key={editing.id} partner={editing} onSaved={rows.reload} />}
    </section>
  );
}

function LoginForm({ partner, onSaved }: { partner: Partner; onSaved: () => void }) {
  const api = useApi();
  const [email, setEmail] = useState(partner.loginEmail ?? '');
  const [password, setPassword] = useState('');
  const [done, setDone] = useState<string | null>(null);
  const action = useAction();
  const run = (fn: () => Promise<unknown>, message: string) =>
    action.run(fn).then((ok) => {
      if (!ok) return;
      setDone(message);
      setPassword('');
      onSaved();
    });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => api.setPartnerLogin(partner.id, email, password), 'Login saved.');
      }}
    >
      <h3>Portal login for {partner.name}</h3>
      <p className="muted">Saving replaces the old login and signs its devices out.</p>
      <label>
        Email
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
      </label>
      <label>
        Password (12 characters or more)
        <input
          type="text"
          autoComplete="off"
          minLength={12}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
      </label>
      <div className="actions">
        <button disabled={action.busy}>Save login</button>
        <button
          type="button"
          disabled={action.busy}
          onClick={() => void run(() => api.removePartnerLogin(partner.id), 'Login removed.')}
        >
          Remove login
        </button>
      </div>
      {done && <p>{done}</p>}
      {action.error && <p className="error">{action.error}</p>}
    </form>
  );
}
