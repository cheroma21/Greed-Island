import { useState } from 'react';
import { editableChallenge, parseAnswers, sealBundle, type Challenge, type Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

// Obviously fake placeholder content: real challenges are entered in the console only.
const TEMPLATE = {
  cardId: null,
  eventId: null,
  partnerId: null,
  title: 'Test Challenge',
  intro: 'Placeholder intro text.',
  delivery: 'web',
  bundleId: null,
  nativeModule: null,
  nativeConfig: {},
  lat: 30.45,
  lng: -91.18,
  radiusM: 40,
  steps: [],
  daylightOnly: false,
  groupMin: 1,
  groupMax: 1,
  timeLimitMinutes: 30,
  maxAttempts: 5,
  retryMinutes: 10,
  grader: { kind: 'answer', minSeconds: 0 },
  lootTableId: null,
  xp: 0,
  currencyMin: 0,
  currencyMax: 0,
  status: 'draft',
};

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;

export function ChallengesPage({ season }: { season: Season }) {
  return (
    <>
      <h2>Challenges</h2>
      <BundlesSection season={season} />
      <ChallengesSection season={season} />
    </>
  );
}

function BundlesSection({ season }: { season: Season }) {
  const api = useApi();
  const bundles = useLoad(() => api.bundles(season.id), `bundles:${season.id}`);
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const action = useAction();

  const upload = () =>
    action.run(async () => {
      if (!file) throw new Error('choose a bundle file');
      const sealed = await sealBundle(new Uint8Array(await file.arrayBuffer()));
      await api.uploadBundle(season.id, name || file.name.replace(/\.html?$/i, ''), sealed);
      setFile(null);
      setName('');
      bundles.reload();
    });

  return (
    <section className="content-section">
      <h3>Web bundles</h3>
      <p className="muted">
        Build a bundle with <code>gi-bundle page.html</code> (web/challenge-sdk). It is encrypted in
        this browser before upload; the server stores only ciphertext and a wrapped key.
      </p>
      {bundles.error && <p className="error">{bundles.error}</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Size</th>
            <th>SHA-256</th>
            <th>Used by</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(bundles.data ?? []).map((b) => (
            <tr key={b.id}>
              <td>{b.name}</td>
              <td>{kb(b.size)}</td>
              <td>
                <code title={b.sha256}>{b.sha256.slice(0, 12)}…</code>
              </td>
              <td>{b.usedBy ?? ''}</td>
              <td>
                <DeleteButton
                  label={b.name}
                  onDelete={() => api.deleteBundle(b.id)}
                  onDeleted={bundles.reload}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void upload();
        }}
      >
        <label>
          Bundle file
          <input
            type="file"
            accept=".html,text/html"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="from file" />
        </label>
        <div className="actions">
          <button disabled={action.busy || !file}>Encrypt and upload</button>
        </div>
        {action.error && <p className="error">{action.error}</p>}
      </form>
    </section>
  );
}

function ChallengesSection({ season }: { season: Season }) {
  const api = useApi();
  const rows = useLoad(() => api.challenges(season.id), `challenges:${season.id}`);
  const blank = JSON.stringify(TEMPLATE, null, 2);
  const [text, setText] = useState(blank);
  const [answers, setAnswers] = useState('');
  const [editing, setEditing] = useState<Challenge | null>(null);
  const action = useAction();

  const reset = () => {
    setText(blank);
    setAnswers('');
    setEditing(null);
  };

  const save = () =>
    action.run(async () => {
      let input: Record<string, unknown>;
      try {
        input = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new Error('not valid JSON');
      }
      const list = parseAnswers(answers);
      const grader = (input.grader ?? {}) as Record<string, unknown>;
      if (list.length > 0) {
        if (grader.kind !== 'answer') throw new Error('answers need grader kind "answer"');
        input.grader = { ...grader, answers: list };
      }
      input.seasonId = season.id;
      if (editing) input.id = editing.id;
      else delete input.id;
      await api.saveChallenge(input);
      reset();
      rows.reload();
    });

  return (
    <section className="content-section">
      <h3>Challenges</h3>
      <p className="muted">
        Locations, answers and bundles never reach a player before they are on site. Answers are
        stored only as salted hashes and are never shown again; leave the box empty when editing to
        keep the current ones. Played challenges can be paused but not deleted.
      </p>
      {rows.error && <p className="error">{rows.error}</p>}
      <table>
        <thead>
          <tr>
            <th>Title</th>
            <th>Key card</th>
            <th>Delivery</th>
            <th>Grader</th>
            <th>Steps</th>
            <th>Event</th>
            <th>Partner</th>
            <th>Status</th>
            <th>Done</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {(rows.data ?? []).map((c) => (
            <tr key={c.id} className={c.id === editing?.id ? 'editing' : ''}>
              <td>{c.title}</td>
              <td>{c.cardNumber === null ? 'none' : `#${c.cardNumber} ${c.cardName ?? ''}`}</td>
              <td>{c.delivery === 'web' ? (c.bundleName ?? 'no bundle') : c.nativeModule}</td>
              <td>{graderLabel(c)}</td>
              <td>{c.steps.length}</td>
              <td>{typeof c.eventName === 'string' ? c.eventName : ''}</td>
              <td>{typeof c.partnerName === 'string' ? c.partnerName : ''}</td>
              <td>{c.status}</td>
              <td>{c.completions}</td>
              <td>
                <button
                  onClick={() => {
                    setEditing(c);
                    setAnswers('');
                    setText(JSON.stringify(editableChallenge(c), null, 2));
                  }}
                >
                  Edit
                </button>
                <DeleteButton
                  label={c.title}
                  onDelete={() => api.deleteChallenge(c.id)}
                  onDeleted={rows.reload}
                />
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
          {editing ? `Edit ${editing.title}` : 'New'} (JSON)
          <textarea rows={14} value={text} onChange={(e) => setText(e.target.value)} />
        </label>
        <label className="wide">
          {editing ? 'Replace answers' : 'Answers'} (one per line; case, accents and punctuation are
          ignored)
          <textarea
            rows={3}
            value={answers}
            onChange={(e) => setAnswers(e.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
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
    </section>
  );
}

function graderLabel(c: Challenge): string {
  const g = c.grader;
  if (!g) return 'missing';
  if (g.kind === 'answer') return `answer (${String(g.answers)} stored)`;
  return g.kind;
}

function DeleteButton(props: {
  label: string;
  onDelete: () => Promise<unknown>;
  onDeleted: () => void;
}) {
  const action = useAction();
  return (
    <>
      <button
        disabled={action.busy}
        onClick={() => {
          if (!confirm(`Delete ${props.label}?`)) return;
          void action.run(props.onDelete).then((ok) => ok && props.onDeleted());
        }}
      >
        Delete
      </button>
      {action.error && <span className="error">{action.error}</span>}
    </>
  );
}
