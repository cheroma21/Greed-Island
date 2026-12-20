import { useState } from 'react';
import type { Player, Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

export function PlayersPage({ season }: { season: Season }) {
  const api = useApi();
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Player[]>([]);
  const [player, setPlayer] = useState<Player | null>(null);
  const search = useAction();

  return (
    <section>
      <h2>Players · {season.name}</h2>
      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          void search.run(async () => setResults(await api.findPlayers(query)));
        }}
      >
        <input
          placeholder="Username prefix or user id"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button disabled={search.busy || query.trim().length < 2}>Find</button>
      </form>
      {search.error && <p className="error">{search.error}</p>}
      <ul className="results">
        {results.map((p) => (
          <li key={p.userId}>
            <button
              className={player?.userId === p.userId ? 'active' : ''}
              onClick={() => setPlayer(p)}
            >
              {p.username}
            </button>{' '}
            <code>{p.userId}</code> {p.phoneVerified ? '' : '(phone not verified)'}
          </li>
        ))}
      </ul>
      {player && <PlayerDetail key={player.userId} player={player} season={season} />}
    </section>
  );
}

function PlayerDetail({ player, season }: { player: Player; season: Season }) {
  const api = useApi();
  const inv = useLoad(
    () => api.inventory(player.userId, season.id),
    `inv:${player.userId}:${season.id}`,
  );
  const cards = useLoad(() => api.cards(season.id), `cards:${season.id}`);
  const [cardId, setCardId] = useState('');
  const [qty, setQty] = useState(1);
  const grant = useAction();
  const card = cards.data?.find((c) => c.id === cardId);

  return (
    <div className="detail">
      <h3>{player.username}</h3>
      {inv.error && <p className="error">{inv.error}</p>}
      {inv.data && (
        <>
          <p>
            Deck {inv.data.deck.used}/{inv.data.deck.slots} slots
            {inv.data.deck.frozen ? ' · frozen for battle' : ''} · Currency {inv.data.currency}
          </p>
          <table>
            <thead>
              <tr>
                <th>Card</th>
                <th>Tier / kind</th>
                <th>Zone</th>
                <th>Qty</th>
              </tr>
            </thead>
            <tbody>
              {inv.data.keyCards.map((k) => (
                <tr key={k.instanceId}>
                  <td>
                    #{String(k.number).padStart(3, '0')} {k.name}
                  </td>
                  <td className={`tier-${k.tier}`}>{k.tier}</td>
                  <td>{k.zone}</td>
                  <td>1</td>
                </tr>
              ))}
              {inv.data.commons.map((c) => (
                <tr key={`${c.cardId}-${c.zone}`}>
                  <td>{c.name}</td>
                  <td>{c.kind}</td>
                  <td>{c.zone}</td>
                  <td>{c.qty}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <form
        className="inline"
        onSubmit={(e) => {
          e.preventDefault();
          if (!card) return;
          const label = card.number ? `#${card.number} ${card.name}` : `${qty} × ${card.name}`;
          if (!confirm(`Grant ${label} to ${player.username}? This is written to the ledger.`))
            return;
          void grant
            .run(() => api.grant(player.userId, card.id, card.kind === 'key' ? undefined : qty))
            .then((ok) => ok && (inv.reload(), cards.reload()));
        }}
      >
        <select value={cardId} onChange={(e) => setCardId(e.target.value)}>
          <option value="">Grant a card…</option>
          {(cards.data ?? []).map((c) => (
            <option key={c.id} value={c.id}>
              {c.number ? `#${String(c.number).padStart(3, '0')} ` : ''}
              {c.name}
              {c.supply ? ` (${c.supply.available} available)` : ''}
            </option>
          ))}
        </select>
        {card && card.kind !== 'key' && (
          <input
            type="number"
            min={1}
            value={qty}
            onChange={(e) => setQty(Number(e.target.value))}
          />
        )}
        <button disabled={grant.busy || !card}>Grant</button>
      </form>
      {grant.error && <p className="error">{grant.error}</p>}
    </div>
  );
}
