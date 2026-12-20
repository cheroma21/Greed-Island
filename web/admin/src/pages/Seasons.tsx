import { useState } from 'react';
import { nextStatuses, type Season } from '../api';
import { useAction, useApi } from '../hooks';

const STATUS_HELP: Record<Season['status'], string> = {
  draft: 'Being built. Card rules can change.',
  live: 'Running. Only one season can be live or post-win.',
  post_win: 'A winner was crowned; play continues with no prize.',
  archived: 'Over. Kept for the record.',
};

export function SeasonsPage({ seasons, onChange }: { seasons: Season[]; onChange: () => void }) {
  const api = useApi();
  const [name, setName] = useState('');
  const action = useAction();

  return (
    <section>
      <h2>Seasons</h2>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          void action
            .run(() => api.createSeason(name))
            .then((ok) => {
              if (ok) {
                setName('');
                onChange();
              }
            });
        }}
      >
        <input
          placeholder="New season name"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <button disabled={action.busy || !name.trim()}>Create</button>
      </form>
      {action.error && <p className="error">{action.error}</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Status</th>
            <th>Cards</th>
            <th>Players</th>
            <th>Started</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {seasons.map((s) => (
            <tr key={s.id}>
              <td>{s.name}</td>
              <td title={STATUS_HELP[s.status]}>{s.status}</td>
              <td>{s.cards}</td>
              <td>{s.players}</td>
              <td>{s.startedAt?.slice(0, 10) ?? '—'}</td>
              <td>
                {nextStatuses(s.status).map((to) => (
                  <button
                    key={to}
                    disabled={action.busy}
                    onClick={() => {
                      if (
                        !confirm(
                          `Move "${s.name}" from ${s.status} to ${to}? This can't be undone.`,
                        )
                      )
                        return;
                      void action
                        .run(() => api.setSeasonStatus(s.id, to))
                        .then((ok) => ok && onChange());
                    }}
                  >
                    → {to}
                  </button>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
