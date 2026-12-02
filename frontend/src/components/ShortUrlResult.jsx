import { useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Link } from 'react-router-dom';
import { copyToClipboard } from '../utils/clipboard';

export default function ShortUrlResult({ result, onDismiss }) {
  const [copied, setCopied] = useState(false);
  const [tokenCopied, setTokenCopied] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [showQr, setShowQr] = useState(false);

  async function copy(text, setter) {
    const ok = await copyToClipboard(text);
    if (ok) {
      setter(true);
      setTimeout(() => setter(false), 1500);
    }
  }

  return (
    <div className="space-y-4 animate-fade-in">
      <div>
        <div className="text-[11px] font-mono uppercase tracking-[0.08em] text-ink-dim mb-1.5">
          Short URL
        </div>
        <div className="flex items-center gap-2 bg-surface-base border border-surface-line rounded-lg px-3 py-2.5">
          <a
            href={result.short_url}
            target="_blank"
            rel="noopener"
            className="flex-1 text-[13px] font-mono text-ink truncate hover:text-brand-500 transition-colors"
          >
            {result.short_url}
          </a>
          <button
            type="button"
            onClick={() => copy(result.short_url, setCopied)}
            className="btn-secondary py-1 px-2.5 text-[11px] font-mono shrink-0"
          >
            {copied ? 'copied' : 'copy'}
          </button>
        </div>
      </div>

      {/* QR + token actions row */}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => setShowQr((v) => !v)}
          className="btn-secondary flex-1 text-[12px] font-mono"
        >
          {showQr ? '− qr code' : '+ qr code'}
        </button>
        <button
          type="button"
          onClick={() => setShowToken((v) => !v)}
          className="btn-secondary flex-1 text-[12px] font-mono"
        >
          {showToken ? '− owner token' : '+ owner token'}
        </button>
      </div>

      {showQr && (
        <div className="flex justify-center p-4 bg-surface-elevated border border-surface-line rounded-lg">
          <div className="p-3 bg-white rounded-lg border border-surface-line inline-block">
            <QRCodeSVG value={result.short_url} size={132} />
          </div>
        </div>
      )}

      {showToken && (
        <div className="rounded-lg bg-surface-elevated border border-surface-line p-3.5 space-y-2">
          <p className="text-accent-amber text-[12px] font-mono">
            owner_token — store it securely
          </p>
          <p className="text-ink-muted text-[11px] font-mono leading-relaxed">
            Required to edit, delete, or inspect analytics for this link.
          </p>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-[11px] bg-surface-base px-2.5 py-2 rounded-lg border border-surface-line text-ink truncate">
              {result.owner_token}
            </code>
            <button
              type="button"
              onClick={() => copy(result.owner_token, setTokenCopied)}
              className="btn-secondary py-1.5 px-2.5 text-[11px] font-mono shrink-0"
            >
              {tokenCopied ? 'copied' : 'copy'}
            </button>
          </div>
        </div>
      )}

      {/* Metadata trace */}
      <div>
        <div className="text-[10px] font-mono uppercase tracking-[0.12em] text-ink-dim mb-1.5">
          Request trace
        </div>
        <div className="bg-surface-base border border-black/[0.06] dark:border-white/[0.06] rounded-md font-mono text-[12px] leading-[1.7] py-2.5 px-3">
          <div className="flex items-center gap-3 text-ink">
            <span className="text-brand-400 font-semibold w-10">POST</span>
            <span className="flex-1 truncate">/api/shorten</span>
            <span className="text-accent-green tabular-nums">201</span>
          </div>
          <div className="pl-[3.25rem] text-accent-green whitespace-pre">short_code   {result.short_code}</div>
          <div className="pl-[3.25rem] text-ink-muted whitespace-pre">stored       postgres</div>
          <div className="pl-[3.25rem] text-ink-muted whitespace-pre">cached       redis  ttl=86400s</div>
          {result._meta?.idempotencyKey && (
            <div className="pl-[3.25rem] text-ink-muted truncate">
              idempotency  {result._meta.replayed ? 'replayed=true' : 'stored'} ({result._meta.idempotencyKey.slice(0, 14)}…)
            </div>
          )}
          {result._meta?.requestId && (
            <div className="pl-[3.25rem] text-ink-dim truncate">
              request_id   {result._meta.requestId}
            </div>
          )}
          {result.expires_at && (
            <div className="pl-[3.25rem] text-accent-amber whitespace-pre">expires_at   {new Date(result.expires_at).toISOString()}</div>
          )}
        </div>
      </div>

      {/* Actions */}
      <div className="flex items-center justify-between gap-3 pt-1">
        <button
          type="button"
          onClick={onDismiss}
          className="text-[12px] font-mono text-ink-muted hover:text-ink transition-colors"
        >
          ← shorten another
        </button>
        <Link
          to={`/analytics/${result.short_code}`}
          state={{ ownerToken: result.owner_token }}
          className="text-[12px] font-mono text-ink-muted hover:text-ink transition-colors"
        >
          view analytics →
        </Link>
      </div>
    </div>
  );
}
