import { useState } from 'react';
import type { Season, Settings } from '../api';
import { useAction, useApi, useLoad } from '../hooks';

const LABELS: Record<keyof Settings, string> = {
  levelCap: 'Level cap',
  deckSlotsBase: 'Deck slots at level 1',
  deckSlotsEvery: '+1 Deck slot every N levels',
  spawnsPerCellMin: 'Spawns per cell (min)',
  spawnsPerCellMax: 'Spawns per cell (max)',
  spawnBucketMinutes: 'Spawns reshuffle every (min)',
  spawnVisibleMeters: 'Spawns visible within (m)',
  engageMeters: 'Fight range (m)',
  locationMaxAgeSeconds: 'Location stale after (s)',
  battleIdleMinutes: 'Idle battle closes after (min)',
  proximityMeters: 'Together in person within (m)',
  proofMaxAgeSeconds: 'Bluetooth proof lasts (s)',
  partyMaxSize: 'Party size limit',
  partyInviteMinutes: 'Party invite lasts (min)',
  tradeIdleMinutes: 'Idle trade closes after (min)',
  tradeLockHours: 'Traded Key card lock (h)',
  battleTurnSeconds: 'Group battle turn limit (s)',
  pvpChallengeMinutes: 'PvP challenge lapses after (min)',
  pvpCooldownMinutes: 'PvP cooldown per pair (min)',
  pvpLevelBlendPercent: 'PvP level blend (%)',
  remotePartyPerDay: 'Remote party card uses per day',
  remoteReadyMinutes: 'Remote join offer lasts (min)',
};

export function SettingsPage({ season }: { season: Season }) {
  const api = useApi();
  const loaded = useLoad(() => api.settings(season.id), `settings:${season.id}`);
  const [draft, setDraft] = useState<Partial<Record<keyof Settings, string>>>({});
  const action = useAction();
  const data = loaded.data;

  const save = () =>
    action.run(async () => {
      const merged: Record<string, number | string> = { ...data?.overrides, ...draft };
      const overrides = Object.fromEntries(
        Object.entries(merged)
          .filter(([, v]) => `${v}`.trim() !== '')
          .map(([k, v]) => [k, Number(v)]),
      ) as Partial<Settings>;
      await api.saveSettings(season.id, overrides);
      setDraft({});
      loaded.reload();
    });

  return (
    <section>
      <h2>Settings · {season.name}</h2>
      <p className="muted">
        Blank means the default. Changes apply right away to new spawns and battles.
      </p>
      {loaded.error && <p className="error">{loaded.error}</p>}
      {data && (
        <form
          className="card-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          {(Object.keys(LABELS) as (keyof Settings)[]).map((k) => (
            <label key={k}>
              {LABELS[k]}
              <input
                type="number"
                placeholder={`${data.effective[k]}`}
                value={draft[k] ?? (data.overrides[k] === undefined ? '' : `${data.overrides[k]}`)}
                onChange={(e) => setDraft({ ...draft, [k]: e.target.value })}
              />
            </label>
          ))}
          <div className="actions">
            <button disabled={action.busy}>Save</button>
          </div>
          {action.error && <p className="error">{action.error}</p>}
        </form>
      )}
    </section>
  );
}
