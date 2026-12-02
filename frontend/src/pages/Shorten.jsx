import { useState } from 'react';
import { Link } from 'react-router-dom';
import ShortenForm from '../components/ShortenForm';
import ShortUrlResult from '../components/ShortUrlResult';
import { useLocalLinks } from '../hooks/useLocalLinks';

export default function Shorten() {
  const [result, setResult] = useState(null);
  const { saveLink } = useLocalLinks();

  function handleSuccess(data) {
    setResult(data);
    saveLink({
      short_code: data.short_code,
      short_url: data.short_url,
      long_url: data.long_url,
      owner_token: data.owner_token,
      created_at: data.created_at,
      expires_at: data.expires_at,
    });
  }

  return (
    <main className="min-h-[calc(100vh-4rem)] py-14 px-6">
      <div className="max-w-lg mx-auto">
        <div className="mb-7">
          <span className="section-eyebrow">New link</span>
          <h1 className="font-display text-[30px] sm:text-[34px] font-bold tracking-[-0.02em] text-ink leading-tight">
            Create a short link
          </h1>
          <p className="text-ink-muted text-[14px] mt-1.5">
            Set an optional custom alias or expiration time for your link.
          </p>
        </div>

        <div className="studio-panel p-6">
          {result ? (
            <ShortUrlResult result={result} onDismiss={() => setResult(null)} />
          ) : (
            <ShortenForm onSuccess={handleSuccess} />
          )}
        </div>

        <div className="mt-5 flex items-center justify-between text-[12px] font-mono text-ink-dim">
          <Link to="/" className="hover:text-ink transition-colors">
            ← back home
          </Link>
          <Link to="/dashboard" className="hover:text-ink transition-colors">
            saved links →
          </Link>
        </div>
      </div>
    </main>
  );
}
