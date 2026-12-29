import { useState } from 'react';
import { GoLink } from '../Handoff';
import { Icon } from '../../ui/icons';
import Magnet from '../../vendor/react-bits/Magnet';

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setState('done');
    } catch {
      setState('failed');
    }
    setTimeout(() => setState('idle'), 2000);
  }
  return (
    <button className="copy" onClick={copy}>
      <Icon name={state === 'done' ? 'check' : 'copy'} size={16} />
      <span role="status">{state === 'done' ? 'Copied' : state === 'failed' ? 'Select the text to copy it' : label}</span>
    </button>
  );
}

export const INSTALL = [
  'git clone https://github.com/Vineetsahoo/Relay-Job-Scheduler.git',
  'cd Relay-Job-Scheduler && cp .env.example .env',
  'sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -base64 32)|; s|^RELAY_ENCRYPTION_KEY=.*|RELAY_ENCRYPTION_KEY=$(openssl rand -base64 32)|" .env',
  'docker compose up -d --build',
];

export function Terminal({ lines }: { lines: string[] }) {
  return (
    <div className="terminal on-ink">
      <Copy text={lines.join('\n')} />
      <pre tabIndex={0} aria-label="Commands">{lines.map((l) => <code key={l}>{l}{'\n'}</code>)}</pre>
    </div>
  );
}

export function Finish() {
  return (
    <section className="finish" aria-labelledby="finish-title">
      <h2 id="finish-title" className="shout">Four commands. One database.</h2>
      <p>You need Docker with Compose. MongoDB comes with the stack.</p>
      <Terminal lines={INSTALL} />
      <div className="finish-row">
        <Magnet padding={50} magnetStrength={5}><GoLink className="pill pill-ink" to="/quickstart" label="Quickstart">Read the quickstart</GoLink></Magnet>
        <GoLink className="pill pill-line" to="/sign-up" label="Sign up">Create an account</GoLink>
      </div>
    </section>
  );
}
