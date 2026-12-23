import { useState } from 'react';
import type { FinaleStatus, PrizeClaim, Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'not yet');

/** Status and payout only: the finale can't be triggered, moved or called off by hand. */
export function FinalePage({ season }: { season: Season }) {
  const api = useApi();
  const status = useLoad(() => api.finale(season.id), `finale:${season.id}`);
  const s = status.data;

  return (
    <section className="content-section">
      <h2>Finale</h2>
      <div className="actions">
        <button onClick={status.reload}>Refresh</button>
      </div>
      {status.error && <p className="error">{status.error}</p>}
      {s && (
        <>
          <Readiness readiness={s.readiness} />
          <State finale={s.finale} />
          {s.finale && s.claim && (
            <ClaimForm
              key={s.claim.updatedAt}
              finaleId={s.finale.id}
              claim={s.claim}
              onSaved={status.reload}
            />
          )}
          {s.standings.length > 0 && (
            <Standings rows={s.standings} winner={s.claim?.userId ?? null} />
          )}
          <Exclusions rows={s.exclusions} onChange={status.reload} />
        </>
      )}
    </section>
  );
}

function Readiness({ readiness: r }: { readiness: FinaleStatus['readiness'] }) {
  const missing = r.missingQuestions;
  return (
    <ul>
      <li className={missing.length > 0 ? 'error' : ''}>
        {missing.length === 0
          ? 'All 100 questions are written.'
          : `${missing.length} questions missing: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? '…' : ''}`}
      </li>
      <li className={r.prizeCard ? '' : 'error'}>
        {r.prizeCard ? 'Card #100 exists.' : 'Card #100 has not been created.'}
      </li>
      <li>The closest player owns {r.closestPlayer} of 99 Key cards.</li>
    </ul>
  );
}

function State({ finale: f }: { finale: FinaleStatus['finale'] }) {
  if (!f) return <p>Not triggered. It starts by itself when a player owns all 99 Key cards.</p>;
  return (
    <>
      <p>
        <strong>
          {f.state === 'finished'
            ? `Finished ${when(f.finishedAt)}.`
            : `${f.state === 'armed' ? 'Ready' : 'Scheduled'}: starts ${when(f.startsAt)}.`}
        </strong>{' '}
        Triggered {when(f.triggeredAt)} by {f.triggeredBy.username ?? 'a deleted account'} (players
        are never told who). Announced: {when(f.announcedAt)}.
      </p>
      {f.delays > 0 && (
        <p className="error">
          Moved to a later evening {f.delays} time{f.delays === 1 ? '' : 's'}: it wasn&apos;t ready
          at its start, or nobody could play.
        </p>
      )}
    </>
  );
}

function ClaimForm({
  finaleId,
  claim,
  onSaved,
}: {
  finaleId: string;
  claim: PrizeClaim;
  onSaved: () => void;
}) {
  const api = useApi();
  const [c, setC] = useState(claim);
  const action = useAction();
  const closed = claim.status === 'paid';
  return (
    <form
      className="stack-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (c.status === 'paid' && !confirm('Mark the prize as paid? This closes the claim.')) {
          return;
        }
        const { status, idVerified, taxForms, note } = c;
        void action
          .run(() => api.saveClaim(finaleId, { status, idVerified, taxForms, note }))
          .then((ok) => ok && onSaved());
      }}
    >
      <h3>Prize claim: {claim.username ?? 'deleted account'}</h3>
      <p className="muted">
        Winner&apos;s user ID: <code>{claim.userId}</code>. Read their history on the Ledger page
        and the signals below before paying. Keep ID documents and tax forms outside this console:
        record only that they were checked.
      </p>
      <fieldset disabled={closed}>
        <label>
          <span>
            <input
              type="checkbox"
              checked={c.idVerified}
              onChange={(e) => setC({ ...c, idVerified: e.target.checked })}
            />{' '}
            ID verified, 18 or older
          </span>
        </label>
        <label>
          <span>
            <input
              type="checkbox"
              checked={c.taxForms}
              onChange={(e) => setC({ ...c, taxForms: e.target.checked })}
            />{' '}
            Tax forms received
          </span>
        </label>
        <label>
          Status
          <select
            value={c.status}
            onChange={(e) => setC({ ...c, status: e.target.value as PrizeClaim['status'] })}
          >
            <option value="pending">Pending</option>
            <option value="paid">Paid</option>
            <option value="void">Void</option>
          </select>
        </label>
        <label>
          Note
          <textarea
            rows={2}
            maxLength={1000}
            value={c.note}
            onChange={(e) => setC({ ...c, note: e.target.value })}
          />
        </label>
        <button disabled={action.busy}>Save claim</button>
      </fieldset>
      {action.error && <p className="error">{action.error}</p>}
    </form>
  );
}

function Standings({ rows, winner }: { rows: FinaleStatus['standings']; winner: string | null }) {
  return (
    <>
      <h3>Top scores</h3>
      <table>
        <thead>
          <tr>
            <th>Rank</th>
            <th>Player</th>
            <th>Right</th>
            <th>Total time</th>
            <th>Anti-cheat signals</th>
            <th>Reports</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.userId}>
              <td>
                {r.excluded ? 'not eligible' : r.rank}
                {r.userId === winner && <strong> winner</strong>}
              </td>
              <td>{r.username ?? r.userId}</td>
              <td>{r.score}</td>
              <td>{(r.totalMs / 1000).toFixed(1)} s</td>
              <td>{r.signals ?? 'none'}</td>
              <td>{r.reports}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function Exclusions({
  rows,
  onChange,
}: {
  rows: FinaleStatus['exclusions'];
  onChange: () => void;
}) {
  const api = useApi();
  const [userId, setUserId] = useState('');
  const [reason, setReason] = useState('');
  const action = useAction();
  const set = (id: string, why: string | null) =>
    action
      .run(() => api.setExclusion(id, why))
      .then((ok) => {
        if (ok) onChange();
        return ok;
      });
  return (
    <>
      <h3>Can&apos;t win the prize</h3>
      <p className="muted">
        The owner, and testers who have seen real challenges or questions. They can play, but are
        skipped when the winner is picked. Applies to every season; add them before the finale ends.
      </p>
      <table>
        <tbody>
          {rows.map((r) => (
            <tr key={r.userId}>
              <td>{r.username ?? r.userId}</td>
              <td>{r.reason}</td>
              <td>
                <button disabled={action.busy} onClick={() => void set(r.userId, null)}>
                  Remove
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form
        className="actions"
        onSubmit={(e) => {
          e.preventDefault();
          void set(userId.trim(), reason).then((ok) => {
            if (!ok) return;
            setUserId('');
            setReason('');
          });
        }}
      >
        <input
          aria-label="User ID"
          placeholder="User ID (from the Players page)"
          value={userId}
          onChange={(e) => setUserId(e.target.value)}
          required
        />
        <input
          aria-label="Reason"
          placeholder="Reason"
          maxLength={200}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          required
        />
        <button disabled={action.busy}>Add</button>
      </form>
      {action.error && <p className="error">{action.error}</p>}
    </>
  );
}
