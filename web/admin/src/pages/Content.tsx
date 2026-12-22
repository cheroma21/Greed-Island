import { useState } from 'react';
import { editableFields, type ContentKind, type ContentRow, type Season } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

export interface Column {
  label: string;
  value: (row: ContentRow) => string;
}

interface Props {
  season: Season;
  kind: ContentKind;
  title: string;
  help: string;
  columns: Column[];
  /** JSON shown when creating a new item. Use obviously fake placeholder content. */
  template: Record<string, unknown>;
}

const show = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/**
 * A list of one kind of world content with a JSON editor. The server validates every
 * field and explains what's wrong; this page only sends what's typed.
 */
export function ContentSection({ season, kind, title, help, columns, template }: Props) {
  const api = useApi();
  const rows = useLoad(() => api.content(kind, season.id), `${kind}:${season.id}`);
  const blank = JSON.stringify(template, null, 2);
  const [text, setText] = useState(blank);
  const [editing, setEditing] = useState<string | null>(null);
  const action = useAction();

  const reset = () => {
    setText(blank);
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
      if (editing) input.id = editing;
      else {
        delete input.id;
        input.seasonId = season.id;
      }
      await api.saveContent(kind, input);
      reset();
      rows.reload();
    });

  return (
    <section className="content-section">
      <h3>{title}</h3>
      <p className="muted">{help}</p>
      {rows.error && <p className="error">{rows.error}</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            {columns.map((c) => (
              <th key={c.label}>{c.label}</th>
            ))}
            <th />
          </tr>
        </thead>
        <tbody>
          {(rows.data ?? []).map((row) => (
            <tr key={row.id} className={row.id === editing ? 'editing' : ''}>
              <td>{row.name}</td>
              {columns.map((c) => (
                <td key={c.label}>{c.value(row)}</td>
              ))}
              <td>
                <button
                  onClick={() => {
                    const { id: _id, ...fields } = editableFields(row);
                    setEditing(row.id);
                    setText(JSON.stringify(fields, null, 2));
                  }}
                >
                  Edit
                </button>
                <DeleteButton kind={kind} row={row} onDeleted={rows.reload} />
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
          {editing ? `Edit ${show(rows.data?.find((r) => r.id === editing)?.name)}` : 'New'} (JSON)
          <textarea rows={10} value={text} onChange={(e) => setText(e.target.value)} />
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

function DeleteButton(props: { kind: ContentKind; row: ContentRow; onDeleted: () => void }) {
  const api = useApi();
  const action = useAction();
  return (
    <>
      <button
        disabled={action.busy}
        onClick={() => {
          if (!confirm(`Delete ${props.row.name}?`)) return;
          void action
            .run(() => api.deleteContent(props.kind, props.row.id))
            .then((ok) => ok && props.onDeleted());
        }}
      >
        Delete
      </button>
      {action.error && <span className="error">{action.error}</span>}
    </>
  );
}

const PLACEHOLDER_RING = [
  [-91.19, 30.45],
  [-91.18, 30.45],
  [-91.18, 30.46],
  [-91.19, 30.46],
  [-91.19, 30.45],
];

export function MonstersPage({ season }: { season: Season }) {
  return (
    <>
      <h2>Monsters · {season.name}</h2>
      <ContentSection
        season={season}
        kind="loot"
        title="Loot tables"
        help="Each roll picks one entry by weight. Rank multiplies rolls (elite ×2, boss ×3). Card ids come from the Cards page."
        columns={[
          { label: 'Rolls', value: (r) => show(r.rolls) },
          { label: 'Entries', value: (r) => show((r.entries as unknown[]).length) },
        ]}
        template={{ name: 'Test Loot', rolls: 1, entries: [] }}
      />
      <ContentSection
        season={season}
        kind="monster"
        title="Monsters"
        help="Roaming monsters (roams: true) appear wherever no habitat applies, picked by roamWeight. Bosses can't be fled from. Abilities: [{ name, weight, effect }] using the card effect format."
        columns={[
          { label: 'Rank', value: (r) => show(r.rank) },
          { label: 'Level', value: (r) => show(r.level) },
          { label: 'Roams', value: (r) => (r.roams ? `yes (${show(r.roamWeight)})` : 'no') },
          { label: 'XP', value: (r) => show(r.xp) },
        ]}
        template={{
          name: 'Test Monster',
          rank: 'normal',
          level: 1,
          stats: { hp: 40, mp: 0, atk: 10, def: 6, mag: 0, res: 4, spd: 8 },
          abilities: [],
          lootTableId: null,
          xp: 10,
          currencyMin: 0,
          currencyMax: 5,
          roams: true,
          roamWeight: 10,
          allowsFlee: true,
          artRef: null,
        }}
      />
    </>
  );
}

export function WorldPage({ season }: { season: Season }) {
  return (
    <>
      <h2>World · {season.name}</h2>
      <p className="muted">
        Geometry is GeoJSON ([lng, lat]); draw it in any GeoJSON editor and paste the geometry here.
        Areas must lie inside the play area.
      </p>
      <ContentSection
        season={season}
        kind="habitat"
        title="Habitats"
        help="Inside a habitat, spawns come from its pool instead of the roaming monsters. Pool: [{ monsterId, weight, timeOfDay? }]."
        columns={[{ label: 'Pool', value: (r) => show((r.pool as unknown[]).length) }]}
        template={{
          name: 'Test Habitat',
          geometry: { type: 'Polygon', coordinates: [PLACEHOLDER_RING] },
          pool: [],
        }}
      />
      <ContentSection
        season={season}
        kind="exclusion"
        title="Exclusion zones"
        help="Roads, water, private property and safe zones. No spawns inside; blocksPvp is used once PvP arrives."
        columns={[
          { label: 'Spawns', value: (r) => (r.blocksSpawns ? 'blocked' : 'allowed') },
          { label: 'PvP', value: (r) => (r.blocksPvp ? 'blocked' : 'allowed') },
        ]}
        template={{
          name: 'Test Zone',
          geometry: { type: 'Polygon', coordinates: [PLACEHOLDER_RING] },
          blocksSpawns: true,
          blocksPvp: false,
        }}
      />
      <ContentSection
        season={season}
        kind="lair"
        title="Lairs"
        help="A fixed monster each player can beat once per respawn window. rewardCardId optionally awards a Key card (skipped if sold out)."
        columns={[
          { label: 'Monster', value: (r) => show(r.monsterName) },
          { label: 'Respawn (min)', value: (r) => show(r.respawnMinutes) },
          { label: 'Reward', value: (r) => show(r.rewardCardName) },
        ]}
        template={{
          name: 'Test Lair',
          lat: 30.4515,
          lng: -91.1871,
          monsterId: '',
          respawnMinutes: 1440,
          rewardCardId: null,
        }}
      />
    </>
  );
}

export function EventsPage({ season }: { season: Season }) {
  // A window starting tomorrow, for the "New" form.
  const [day] = useState(() => Date.now() + 86_400_000);
  const at = (ms: number) => new Date(ms).toISOString().slice(0, 16) + ':00Z';
  return (
    <>
      <h2>Events and shops · {season.name}</h2>
      <ContentSection
        season={season}
        kind="event"
        title="Events"
        help="Set a challenge's eventId to make it exist only while the event is live. To postpone, edit the window, or set status to postponed until you know the new date; cancelled closes it for good. For the next occurrence, give the same event its new window. Times need an offset, like 2027-01-01T18:00:00-06:00. spawnBonus adds up to 5 monsters per cell from spawnPool, and partyMaxSize allows bigger parties inside the area."
        columns={[
          { label: 'Phase', value: (r) => show(r.phase) },
          { label: 'Starts', value: (r) => new Date(show(r.startsAt)).toLocaleString() },
          { label: 'Ends', value: (r) => new Date(show(r.endsAt)).toLocaleString() },
          { label: 'Challenges', value: (r) => show(r.challengeCount) },
        ]}
        template={{
          name: 'Test Event',
          geometry: { type: 'Polygon', coordinates: [PLACEHOLDER_RING] },
          startsAt: at(day),
          endsAt: at(day + 4 * 3_600_000),
          status: 'scheduled',
          spawnPool: [],
          spawnBonus: 0,
          partyMaxSize: null,
        }}
      />
      <ContentSection
        season={season}
        kind="shop"
        title="Shops"
        help="Each shop covers a district. price is what players pay, buyback what they are paid; leave one null to only sell or only buy. Commons only. No shop may buy a card for more than any shop sells it."
        columns={[
          { label: 'Open', value: (r) => (r.open ? 'yes' : 'no') },
          { label: 'Items', value: (r) => show((r.items as unknown[]).length) },
        ]}
        template={{
          name: 'Test Shop',
          greeting: 'Placeholder greeting.',
          geometry: { type: 'Polygon', coordinates: [PLACEHOLDER_RING] },
          open: true,
          items: [{ cardId: '', price: 10, buyback: 4, dailyLimit: null }],
        }}
      />
    </>
  );
}
