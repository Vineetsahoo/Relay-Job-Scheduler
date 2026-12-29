import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { Queue } from '../api/types';
import { useProjects } from '../ProjectContext';
import { useGo } from '../site/Handoff';
import { Icon, IconName } from '../ui/icons';
import { useBase } from './base';
import { NAV } from './Layout';

interface Item { key: string; label: string; hint: string; icon: IconName; run: () => void }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ctrl/⌘ K. No entrance animation: it is opened from the keyboard, many times a day. */
export function CommandPalette({ onClose }: { onClose: () => void }) {
  const base = useBase();
  const navigate = useNavigate();
  const go = useGo();
  const { projects, activeProject, setActiveProjectId } = useProjects();
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const [queues, setQueues] = useState<Queue[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const uid = useId();

  useEffect(() => { dialog.current?.showModal(); }, []);
  useEffect(() => {
    if (activeProject) api.get(`/api/queues?project_id=${activeProject.id}`).then((r) => setQueues(r.data)).catch(() => undefined);
  }, [activeProject]);

  const items = useMemo<Item[]>(() => {
    const open = (path: string) => () => navigate(base + path);
    const all: Item[] = [
      ...NAV.map((n) => ({ key: `p${n.to}`, label: n.label, hint: 'Page', icon: n.icon, run: open(n.to) })),
      ...queues.map((q) => ({ key: q.id, label: q.name, hint: q.is_paused ? 'Queue, paused' : 'Queue', icon: 'queues' as const, run: open(`/queues/${q.id}`) })),
      ...projects.filter((p) => p.id !== activeProject?.id).map((p) => ({ key: p.id, label: p.name, hint: 'Switch project', icon: 'home' as const, run: () => setActiveProjectId(p.id) })),
      { key: 'site', label: 'Relay website', hint: 'Leave the dashboard', icon: 'site', run: () => go('/', 'Relay') },
    ];
    const q = query.trim().toLowerCase();
    const hits = all.filter((i) => `${i.label} ${i.hint}`.toLowerCase().includes(q));
    if (UUID.test(q)) hits.unshift({ key: 'job', label: `Open job ${q.slice(0, 8)}`, hint: 'Job', icon: 'bolt', run: open(`/jobs/${q}`) });
    return hits;
  }, [query, queues, projects, activeProject, base, navigate, go, setActiveProjectId]);

  const active = Math.min(at, items.length - 1);
  useEffect(() => {
    document.getElementById(`${uid}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, uid]);

  function choose(i: Item | undefined) {
    if (!i) return;
    onClose();
    i.run();
  }

  return (
    <dialog ref={dialog} className="palette" aria-label="Jump to a page, queue or job" onClose={onClose} onClick={(e) => { if (e.target === dialog.current) onClose(); }}>
      <div className="palette-in">
        <div className="palette-field">
          <Icon name="search" />
          <input
            autoFocus role="combobox" aria-expanded="true" aria-controls={`${uid}-list`} aria-label="Page, queue or job id"
            aria-activedescendant={items.length ? `${uid}-${active}` : undefined}
            placeholder="Page, queue or job id" value={query}
            onChange={(e) => { setQuery(e.target.value); setAt(0); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { e.preventDefault(); setAt((active + 1) % Math.max(1, items.length)); }
              else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((active - 1 + items.length) % Math.max(1, items.length)); }
              else if (e.key === 'Enter') { e.preventDefault(); choose(items[active]); }
            }}
          />
        </div>
        <ul id={`${uid}-list`} role="listbox" aria-label="Results">
          {items.map((i, n) => (
            <li key={i.key} id={`${uid}-${n}`} role="option" aria-selected={n === active} onPointerMove={() => setAt(n)} onClick={() => choose(i)}>
              <Icon name={i.icon} size={18} />{i.label}<small>{i.hint}</small>
            </li>
          ))}
        </ul>
        {items.length === 0 && <p>Nothing matches. Paste a full job id to open that job.</p>}
      </div>
    </dialog>
  );
}
