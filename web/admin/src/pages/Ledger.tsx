import { useState } from 'react';
import type { LedgerEntry, Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

const short = (id: string | null) => (id ? id.slice(0, 8) : '—');

export function LedgerPage({ season }: { season: Season }) {
  const api = useApi();
  const [userId, setUserId] = useState('');
  const [filter, setFilter] = useState<{ userId?: string }>({});
  const [older, setOlder] = useState<LedgerEntry[]>([]);
  const first = useLoad(
    () => api.ledger({ seasonId: season.id, ...filter }),
    `ledger:${season.id}:${filter.userId ?? ''}`,
  );
  const more = useAction();
  const topup = useAction();
  const [topupResult, setTopupResult] = useState<string | null>(null);
  const entries = [...(first.data ?? []), ...older];
  const last = entries[entries.length - 1];

  return (
    <section>
      <h2>Ledger · {season.name}</h2>
      <p className="muted">Append-only record of every grant, consume, transfer and top-up.</p>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          setOlder([]);
          setFilter(userId.trim() ? { userId: userId.trim() } : {});
        }}
      >
        <input
          placeholder="Filter by user id"
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
        />
        <button>Apply</button>
        <button
          type="button"
          disabled={topup.busy}
          title="Adds 5 copies to every sold-out card. Runs at most once per month; the scheduler normally does this."
          onClick={() =>
            void topup.run(async () => {
              const r = await api.topup(season.id);
              setTopupResult(
                r.alreadyRan
                  ? 'Already ran this month.'
                  : `Topped up ${r.cardsToppedUp} sold-out card(s).`,
              );
              setOlder([]);
              first.reload();
            })
          }
        >
          Run monthly top-up
        </button>
      </form>
      {topupResult && <p>{topupResult}</p>}
      {(first.error ?? more.error ?? topup.error) && (
        <p className="error">{first.error ?? more.error ?? topup.error}</p>
      )}
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Time (UTC)</th>
            <th>Op</th>
            <th>Card</th>
            <th>Qty</th>
            <th>From</th>
            <th>To</th>
            <th>Via</th>
            <th>Ref</th>
            <th>Actor</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.id}>
              <td>{e.id}</td>
              <td>{e.ts.replace('T', ' ').replace('Z', '')}</td>
              <td>{e.op}</td>
              <td>
                {e.cardNumber ? `#${String(e.cardNumber).padStart(3, '0')} ` : ''}
                {e.cardName}
              </td>
              <td>{e.qty}</td>
              <td title={e.fromUser ?? ''}>{short(e.fromUser)}</td>
              <td title={e.toUser ?? ''}>{short(e.toUser)}</td>
              <td>{e.via ?? '—'}</td>
              <td>{e.refType ? `${e.refType}${e.refId ? `:${e.refId}` : ''}` : '—'}</td>
              <td title={e.actor ?? ''}>{short(e.actor)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {last && entries.length % 50 === 0 && (
        <button
          disabled={more.busy}
          onClick={() =>
            void more.run(async () => {
              const page = await api.ledger({ seasonId: season.id, ...filter, beforeId: last.id });
              setOlder((o) => [...o, ...page]);
            })
          }
        >
          Older
        </button>
      )}
    </section>
  );
}
