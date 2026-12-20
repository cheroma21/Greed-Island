import { GI, type ChallengeInfo } from '@greed-island/challenge-sdk';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const status = $<HTMLParagraphElement>('status');

function render(info: ChallengeInfo) {
  $('title').textContent = info.title;
  $('intro').textContent = info.intro;
  const list = $('steps');
  list.replaceChildren(
    ...info.steps.map((name, i) => {
      const li = document.createElement('li');
      li.textContent = name;
      if (i < info.stepsDone) li.className = 'done';
      return li;
    }),
  );
  $('checkin').hidden = info.stepsDone >= info.steps.length;
  status.textContent = `${info.attemptsLeft} attempts left`;
}

async function refresh() {
  render(await GI.info());
}

$('checkin').addEventListener('click', async () => {
  try {
    const r = await GI.checkIn();
    status.textContent = `Checked in at ${r.checkedIn}`;
    await refresh();
  } catch (e) {
    status.textContent = e instanceof Error ? e.message : String(e);
  }
});

$<HTMLFormElement>('form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const r = await GI.submit({ answer: $<HTMLInputElement>('answer').value });
  switch (r.outcome) {
    case 'passed':
      await GI.haptic('success');
      status.textContent = 'Correct!';
      break;
    case 'wrong':
      await GI.haptic('error');
      status.textContent = `Not quite. ${r.attemptsLeft} attempts left.`;
      break;
    case 'steps_missing':
      status.textContent = 'Check in at every step first.';
      break;
    case 'too_fast':
      status.textContent = 'Take your time.';
      break;
    case 'failed':
      status.textContent = `Out of attempts. Try again in ${r.retryMinutes ?? 0} min.`;
      break;
  }
});

if (GI.isAvailable()) void refresh();
else status.textContent = 'Open this inside the app, or build it with --mock.';
