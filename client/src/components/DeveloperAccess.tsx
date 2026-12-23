import { useEffect, useState } from 'react';
import { api, PUBLIC_API_URL, ApiRequestError } from '../api/client';
import { Project, Queue } from '../api/types';
import { Modal } from './Modal';
import { SecretField } from './SecretField';

type Confirm = 'revoke-key' | 'rotate-key' | 'rotate-secret' | null;

const ADMIN_ROLES = ['owner', 'admin'];

function quickstartCurl(queueName: string): string {
  return [
    `curl -X POST ${PUBLIC_API_URL}/v1/queues/${encodeURIComponent(queueName)}/jobs \\`,
    `  -H "Authorization: Bearer $RELAY_API_KEY" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Idempotency-Key: order-1042" \\`,
    `  -d '{`,
    `    "type": "http",`,
    `    "payload": {`,
    `      "url": "https://example.com/webhooks/relay",`,
    `      "method": "POST",`,
    `      "body": { "event": "order.created", "order_id": 1042 }`,
    `    }`,
    `  }'`,
  ].join('\n');
}

export function DeveloperAccess({
  project,
  role,
  onProjectChange,
}: {
  project: Project;
  role: string | undefined;
  onProjectChange: (patch: Partial<Project>) => void;
}) {
  const [forbidden, setForbidden] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [firstQueue, setFirstQueue] = useState<string | null>(null);
  const [curlCopied, setCurlCopied] = useState(false);

  const canManage = !!role && ADMIN_ROLES.includes(role) && !forbidden;

  // A different project must not inherit a one-time secret or an old error.
  useEffect(() => {
    setNewKey(null);
    setNewSecret(null);
    setError(null);
    setConfirm(null);
    setForbidden(false);
  }, [project.id]);

  useEffect(() => {
    let cancelled = false;
    api
      .get(`/api/queues?project_id=${project.id}`)
      .then((res) => {
        if (!cancelled) setFirstQueue((res.data as Queue[])[0]?.name ?? null);
      })
      .catch(() => {
        if (!cancelled) setFirstQueue(null);
      });
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
      setConfirm(null);
    } catch (err) {
      if (err instanceof ApiRequestError && err.status === 403) {
        setForbidden(true);
        setConfirm(null);
      } else {
        setError(err instanceof Error ? err.message : 'Something went wrong. Try again.');
      }
    } finally {
      setBusy(false);
    }
  }

  const createKey = () =>
    run(async () => {
      const { key, prefix } = await api.createApiKey(project.id);
      setNewKey(key);
      onProjectChange({ api_key_prefix: prefix });
    });

  const revokeKey = () =>
    run(async () => {
      await api.revokeApiKey(project.id);
      setNewKey(null);
      onProjectChange({ api_key_prefix: null });
    });

  const rotateSecret = () =>
    run(async () => {
      const { secret } = await api.rotateSigningSecret(project.id);
      setNewSecret(secret);
      onProjectChange({ signing_secret_set: true });
    });

  const curl = quickstartCurl(firstQueue ?? 'your-queue');

  async function copyCurl() {
    try {
      await navigator.clipboard.writeText(curl);
      setCurlCopied(true);
      setTimeout(() => setCurlCopied(false), 2000);
    } catch {
      setCurlCopied(false);
    }
  }

  return (
    <div className="panel fade-in-2 dev-access" style={{ gridColumn: '1 / -1' }}>
      <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 4 }}>
        Developer access
      </div>
      <div className="panel-underline" style={{ marginBottom: 20 }} />

      {!canManage && (
        <div className="notice" role="status">
          Only org owners and admins can manage keys.
        </div>
      )}
      {error && !confirm && (
        <div className="error-text" role="alert" style={{ marginTop: 0, marginBottom: 14 }}>
          {error}
        </div>
      )}

      {/* ── API key ── */}
      <section className="access-section" aria-labelledby="api-key-heading">
        <div className="access-head">
          <div>
            <h4 id="api-key-heading" className="access-title">API key</h4>
            <p className="access-help">Authenticates requests to the /v1 API for this project.</p>
          </div>
          {canManage && (
            <div className="access-actions">
              {project.api_key_prefix ? (
                <>
                  <button className="btn btn-sm" onClick={() => setConfirm('rotate-key')} disabled={busy}>Rotate key</button>
                  <button className="btn btn-sm btn-danger" onClick={() => setConfirm('revoke-key')} disabled={busy}>Revoke</button>
                </>
              ) : (
                <button className="btn btn-sm btn-primary" onClick={createKey} disabled={busy}>
                  {busy ? 'Creating…' : 'Create key'}
                </button>
              )}
            </div>
          )}
        </div>
        <div className="access-current">
          {project.api_key_prefix ? (
            <span className="mono" translate="no">{project.api_key_prefix}…</span>
          ) : (
            <span className="text-secondary">No key yet</span>
          )}
        </div>
        {newKey && (
          <div className="reveal-box">
            <SecretField label="New API key" value={newKey} />
            <button className="btn btn-sm" onClick={() => setNewKey(null)}>Done</button>
          </div>
        )}
      </section>

      {/* ── Signing secret ── */}
      <section className="access-section" aria-labelledby="signing-secret-heading">
        <div className="access-head">
          <div>
            <h4 id="signing-secret-heading" className="access-title">Signing secret</h4>
            <p className="access-help">
              Signs every HTTP delivery. Your receiver verifies the <span className="mono">Relay-Signature</span> header with it.
            </p>
          </div>
          {canManage && (
            <div className="access-actions">
              <button className="btn btn-sm" onClick={() => setConfirm('rotate-secret')} disabled={busy}>
                {project.signing_secret_set ? 'Rotate' : 'Generate secret'}
              </button>
            </div>
          )}
        </div>
        <div className="access-current">
          {project.signing_secret_set ? (
            <span className="mono">whsec_••••••••••••</span>
          ) : (
            <span className="text-secondary">No secret yet</span>
          )}
        </div>
        {newSecret && (
          <div className="reveal-box">
            <SecretField label="New signing secret" value={newSecret} />
            <p className="access-help" style={{ margin: '0 0 12px' }}>
              The previous secret keeps working for 24 hours, so you can update your receivers first.
            </p>
            <button className="btn btn-sm" onClick={() => setNewSecret(null)}>Done</button>
          </div>
        )}
      </section>

      {/* ── Quickstart ── */}
      <section className="access-section" aria-labelledby="quickstart-heading" style={{ borderBottom: 'none', paddingBottom: 0 }}>
        <div className="access-head">
          <div>
            <h4 id="quickstart-heading" className="access-title">Quickstart</h4>
            <p className="access-help">
              Set <span className="mono">RELAY_API_KEY</span> to your key, then queue an HTTP job
              {firstQueue ? <> on <span className="mono" translate="no">{firstQueue}</span></> : <>. Replace <span className="mono">your-queue</span> with a queue name</>}.
            </p>
          </div>
          <div className="access-actions">
            <button className="btn btn-sm" onClick={copyCurl}>{curlCopied ? 'Copied' : 'Copy'}</button>
          </div>
        </div>
        <pre className="code-block" tabIndex={0} aria-label="curl example">{curl}</pre>
      </section>

      {confirm === 'revoke-key' && (
        <Modal title="Revoke API key?" onClose={() => setConfirm(null)}>
          <p className="confirm-text">
            Requests that use <span className="mono">{project.api_key_prefix}…</span> will fail with 401 right away.
            Jobs already in your queues keep running.
          </p>
          {error && <div className="error-text" role="alert">{error}</div>}
          <div className="row spacer-top">
            <button className="btn" onClick={() => setConfirm(null)}>Keep key</button>
            <button className="btn btn-danger" onClick={revokeKey} disabled={busy}>{busy ? 'Revoking…' : 'Revoke key'}</button>
          </div>
        </Modal>
      )}
      {confirm === 'rotate-key' && (
        <Modal title="Rotate API key?" onClose={() => setConfirm(null)}>
          <p className="confirm-text">
            Relay creates a new key and the current one stops working right away. Update every service that
            uses it. The new key is shown once.
          </p>
          {error && <div className="error-text" role="alert">{error}</div>}
          <div className="row spacer-top">
            <button className="btn" onClick={() => setConfirm(null)}>Keep current key</button>
            <button className="btn btn-primary" onClick={createKey} disabled={busy}>{busy ? 'Rotating…' : 'Rotate key'}</button>
          </div>
        </Modal>
      )}
      {confirm === 'rotate-secret' && (
        <Modal title={project.signing_secret_set ? 'Rotate signing secret?' : 'Generate signing secret?'} onClose={() => setConfirm(null)}>
          <p className="confirm-text">
            {project.signing_secret_set
              ? 'Relay signs new deliveries with a new secret. The current secret stays valid for 24 hours, so you can update your receivers without dropping events. The new secret is shown once.'
              : 'Relay creates a signing secret for this project and shows it once.'}
          </p>
          {error && <div className="error-text" role="alert">{error}</div>}
          <div className="row spacer-top">
            <button className="btn" onClick={() => setConfirm(null)}>Keep current secret</button>
            <button className="btn btn-primary" onClick={rotateSecret} disabled={busy}>
              {busy ? 'Working…' : project.signing_secret_set ? 'Rotate secret' : 'Generate secret'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
