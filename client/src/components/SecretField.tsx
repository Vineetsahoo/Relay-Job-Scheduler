import { useState } from 'react';

/** A read-only, copy-to-clipboard field for a value the API shows only once. */
export function SecretField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setCopyFailed(false);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
    }
  }

  return (
    <div className="field">
      <label>{label}</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <input
          readOnly
          value={value}
          aria-label={label}
          spellCheck={false}
          autoComplete="off"
          onFocus={(e) => e.currentTarget.select()}
          style={{ fontFamily: 'var(--font-mono)', fontSize: 12, minWidth: 0 }}
        />
        <button type="button" className="btn btn-sm" onClick={copy} style={{ flexShrink: 0, gap: 5 }}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div className="secret-warning" role="status">
        {copyFailed
          ? 'Could not copy automatically. Select the value and copy it manually.'
          : "Copy this now. You won't be able to see it again."}
      </div>
    </div>
  );
}
