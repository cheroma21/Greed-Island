import { useState } from 'react';
import type { Card, CardInput, Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

const KINDS = ['key', 'spell', 'weapon', 'gear', 'consumable', 'skin', 'trade', 'remote_party'];

function emptyForm(): CardInput {
  return { kind: 'key', number: null, name: '', cap: null, deckSlotCost: 1, artRef: null };
}

function toForm(card: Card): CardInput {
  return {
    id: card.id,
    kind: card.kind,
    number: card.number,
    name: card.name,
    cap: card.cap,
    deckSlotCost: card.deckSlotCost,
    artRef: card.artRef,
    battleEffect: card.battleEffect,
  };
}

const num = (v: string): number | null => (v.trim() === '' ? null : Number(v));

export function CardsPage({ season }: { season: Season }) {
  const api = useApi();
  const cards = useLoad(() => api.cards(season.id), `cards:${season.id}`);
  const [form, setForm] = useState<CardInput>(emptyForm);
  const [effect, setEffect] = useState('{}');
  const action = useAction();
  const locked = season.status !== 'draft';
  const isKey = form.kind === 'key';

  const save = () =>
    action.run(async () => {
      let battleEffect: Record<string, unknown>;
      try {
        battleEffect = JSON.parse(effect) as Record<string, unknown>;
      } catch {
        throw new Error('battle effect must be valid JSON');
      }
      const input: CardInput = {
        ...form,
        battleEffect,
        number: isKey ? form.number : null,
        cap: isKey ? form.cap : null,
      };
      if (!input.id) input.seasonId = season.id;
      await api.saveCard(input);
      setForm(emptyForm());
      setEffect('{}');
      cards.reload();
    });

  const keys = (cards.data ?? []).filter((c) => c.kind === 'key');
  const commons = (cards.data ?? []).filter((c) => c.kind !== 'key');

  return (
    <section>
      <h2>Cards · {season.name}</h2>
      <p className="muted">
        {keys.length}/100 Key cards defined. Tier follows the number (#1–10 Mythic, #11–20
        Legendary, #21–50 Epic, #51–100 Rare). #100 is the finale prize (cap 1).
        {locked && ' The season has left draft: number, kind and slot cost are locked.'}
      </p>

      <form
        className="card-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <h3>{form.id ? 'Edit card' : 'New card'}</h3>
        <label>
          Kind
          <select
            value={form.kind}
            disabled={locked && !!form.id}
            onChange={(e) => setForm({ ...form, kind: e.target.value })}
          >
            {KINDS.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        {isKey && (
          <label>
            Number
            <input
              type="number"
              min={1}
              max={100}
              disabled={locked && !!form.id}
              value={form.number ?? ''}
              onChange={(e) => setForm({ ...form, number: num(e.target.value) })}
            />
          </label>
        )}
        <label>
          Name
          <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        {isKey && (
          <label>
            Cap
            <input
              type="number"
              min={1}
              value={form.cap ?? ''}
              onChange={(e) => setForm({ ...form, cap: num(e.target.value) })}
            />
          </label>
        )}
        <label>
          Deck slots
          <input
            type="number"
            min={0}
            max={10}
            disabled={locked && !!form.id}
            value={form.deckSlotCost}
            onChange={(e) => setForm({ ...form, deckSlotCost: Number(e.target.value) })}
          />
        </label>
        <label>
          Art ref
          <input
            value={form.artRef ?? ''}
            onChange={(e) => setForm({ ...form, artRef: e.target.value || null })}
          />
        </label>
        <label className="wide">
          Battle effect (JSON)
          <textarea rows={3} value={effect} onChange={(e) => setEffect(e.target.value)} />
        </label>
        <div className="actions">
          <button disabled={action.busy}>{form.id ? 'Save' : 'Create'}</button>
          {form.id && (
            <button
              type="button"
              onClick={() => {
                setForm(emptyForm());
                setEffect('{}');
              }}
            >
              Cancel
            </button>
          )}
        </div>
        {action.error && <p className="error">{action.error}</p>}
      </form>

      {cards.error && <p className="error">{cards.error}</p>}
      <h3>Key cards</h3>
      <table>
        <thead>
          <tr>
            <th>#</th>
            <th>Tier</th>
            <th>Name</th>
            <th>Cap</th>
            <th>Issued</th>
            <th>Burned</th>
            <th>Top-ups</th>
            <th>Available</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {keys.map((c) => (
            <tr key={c.id} className={c.supply?.available === 0 ? 'sold-out' : ''}>
              <td>{String(c.number).padStart(3, '0')}</td>
              <td className={`tier-${c.tier}`}>{c.tier}</td>
              <td>{c.name}</td>
              <td>{c.cap}</td>
              <td>{c.supply?.issued}</td>
              <td>{c.supply?.burned}</td>
              <td>{c.supply?.topups}</td>
              <td>{c.supply?.available}</td>
              <td>
                <RowActions
                  card={c}
                  locked={locked}
                  onEdit={() => {
                    setForm(toForm(c));
                    setEffect(JSON.stringify(c.battleEffect, null, 2));
                  }}
                  onDeleted={cards.reload}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3>Commons (unlimited)</h3>
      <table>
        <thead>
          <tr>
            <th>Kind</th>
            <th>Name</th>
            <th>Deck slots</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {commons.map((c) => (
            <tr key={c.id}>
              <td>{c.kind}</td>
              <td>{c.name}</td>
              <td>{c.deckSlotCost}</td>
              <td>
                <RowActions
                  card={c}
                  locked={locked}
                  onEdit={() => {
                    setForm(toForm(c));
                    setEffect(JSON.stringify(c.battleEffect, null, 2));
                  }}
                  onDeleted={cards.reload}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function RowActions(props: {
  card: Card;
  locked: boolean;
  onEdit: () => void;
  onDeleted: () => void;
}) {
  const api = useApi();
  const action = useAction();
  return (
    <>
      <button onClick={props.onEdit}>Edit</button>
      {!props.locked && (
        <button
          disabled={action.busy}
          onClick={() => {
            if (!confirm(`Delete ${props.card.name}?`)) return;
            void action
              .run(() => api.deleteCard(props.card.id))
              .then((ok) => ok && props.onDeleted());
          }}
        >
          Delete
        </button>
      )}
      {action.error && <span className="error">{action.error}</span>}
    </>
  );
}
