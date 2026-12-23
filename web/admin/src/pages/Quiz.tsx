import { useState } from 'react';
import type { QuizQuestion, QuizSlot, Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

const BLANK: QuizQuestion = { prompt: '', choices: ['', '', '', ''], correctIndex: 0 };

/** One question per Key card, plus the special question 100. */
export function QuizPage({ season }: { season: Season }) {
  const api = useApi();
  const slots = useLoad(() => api.quiz(season.id), `quiz:${season.id}`);
  const [open, setOpen] = useState<number | null>(null);
  const rows = slots.data ?? [];
  const written = rows.filter((r) => r.question).length;

  return (
    <section className="content-section">
      <h2>Quiz</h2>
      <p className="muted">
        {written} of 100 written. The finale needs all of them. Questions are encrypted on the
        server and lock 5 minutes before the finale starts. Players see the choices in a different
        order each.
      </p>
      {slots.error && <p className="error">{slots.error}</p>}
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>About</th>
            <th>Question</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) =>
            r.ordinal === open ? (
              <tr key={r.ordinal} className="editing">
                <td>{r.ordinal}</td>
                <td colSpan={3}>
                  <QuestionForm
                    season={season}
                    slot={r}
                    onDone={(saved) => {
                      setOpen(null);
                      if (saved) slots.reload();
                    }}
                  />
                </td>
              </tr>
            ) : (
              <tr key={r.ordinal}>
                <td>{r.ordinal}</td>
                <td>{about(r)}</td>
                <td>{r.question?.prompt ?? <span className="error">missing</span>}</td>
                <td>
                  <button onClick={() => setOpen(r.ordinal)}>
                    {r.question ? 'Edit' : 'Write'}
                  </button>
                </td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </section>
  );
}

function about(slot: QuizSlot): string {
  if (slot.ordinal === 100) return 'Special question';
  return [slot.cardName ?? 'no card yet', slot.challengeTitle].filter(Boolean).join(': ');
}

function QuestionForm({
  season,
  slot,
  onDone,
}: {
  season: Season;
  slot: QuizSlot;
  onDone: (saved: boolean) => void;
}) {
  const api = useApi();
  const [q, setQ] = useState(slot.question ?? BLANK);
  const action = useAction();
  const save = (question: QuizQuestion | null) =>
    void action
      .run(() => api.saveQuestion(season.id, slot.ordinal, question))
      .then((ok) => ok && onDone(true));

  return (
    <form
      className="stack-form"
      onSubmit={(e) => {
        e.preventDefault();
        save(q);
      }}
    >
      <strong>{about(slot)}</strong>
      <label>
        Question
        <textarea
          rows={2}
          maxLength={500}
          value={q.prompt}
          onChange={(e) => setQ({ ...q, prompt: e.target.value })}
          required
        />
      </label>
      {q.choices.map((c, i) => (
        <div key={i} className="actions">
          <input
            type="radio"
            name={`correct-${slot.ordinal}`}
            aria-label={`Choice ${i + 1} is right`}
            checked={q.correctIndex === i}
            onChange={() => setQ({ ...q, correctIndex: i })}
          />
          <input
            aria-label={`Choice ${i + 1}`}
            maxLength={200}
            value={c}
            onChange={(e) =>
              setQ({ ...q, choices: q.choices.map((old, k) => (k === i ? e.target.value : old)) })
            }
            required
          />
        </div>
      ))}
      <p className="muted">Mark the right choice.</p>
      <div className="actions">
        <button disabled={action.busy}>Save</button>
        <button type="button" onClick={() => onDone(false)}>
          Cancel
        </button>
        {slot.question && (
          <button
            type="button"
            disabled={action.busy}
            onClick={() => confirm(`Clear question ${slot.ordinal}?`) && save(null)}
          >
            Clear
          </button>
        )}
      </div>
      {action.error && <p className="error">{action.error}</p>}
    </form>
  );
}
