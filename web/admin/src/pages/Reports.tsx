import { useState } from 'react';
import type { Report } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

/** The review queue: player reports, newest first. Not tied to a season. */
export function ReportsPage() {
  const api = useApi();
  const [status, setStatus] = useState<Report['status']>('open');
  const reports = useLoad(() => api.reports(status), `reports:${status}`);

  return (
    <>
      <h2>Reports</h2>
      <p className="muted">
        Players report each other from the nearby list and friends list. Blocking is handled by the
        players themselves; act on repeat reports (the count is every report ever filed against that
        player).
      </p>
      <div className="actions">
        {(['open', 'resolved'] as const).map((s) => (
          <button key={s} className={s === status ? 'active' : ''} onClick={() => setStatus(s)}>
            {s[0]?.toUpperCase() + s.slice(1)}
          </button>
        ))}
      </div>
      {reports.error && <p className="error">{reports.error}</p>}
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>Reported</th>
            <th>Reason</th>
            <th>Note</th>
            <th>By</th>
            <th>{status === 'open' ? '' : 'Resolution'}</th>
          </tr>
        </thead>
        <tbody>
          {(reports.data ?? []).map((r) => (
            <tr key={r.id}>
              <td>{new Date(r.createdAt).toLocaleString()}</td>
              <td>
                {r.target.username}
                {r.targetReports > 1 && <span className="muted"> ({r.targetReports} reports)</span>}
                <br />
                <code className="muted">{r.target.userId}</code>
              </td>
              <td>{r.reason.replace('_', ' ')}</td>
              <td>{r.note}</td>
              <td>{r.reporter.username}</td>
              <td>
                {status === 'open' ? <Resolve id={r.id} onDone={reports.reload} /> : r.resolution}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {reports.data?.length === 0 && <p className="muted">Nothing here.</p>}
    </>
  );
}

function Resolve({ id, onDone }: { id: string; onDone: () => void }) {
  const api = useApi();
  const [text, setText] = useState('');
  const action = useAction();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(() => api.resolveReport(id, text)).then((ok) => ok && onDone());
      }}
    >
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="What was done"
        required
      />
      <button disabled={action.busy}>Resolve</button>
      {action.error && <span className="error">{action.error}</span>}
    </form>
  );
}
