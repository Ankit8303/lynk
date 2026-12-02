import { useLocalLinks } from '../hooks/useLocalLinks';
import LinkCard from '../components/LinkCard';
import { Link } from 'react-router-dom';

export default function Dashboard() {
  const { links, updateLocalLink, removeLink } = useLocalLinks();

  return (
    <main className="min-h-[calc(100vh-4rem)] py-14 px-6">
      <div className="max-w-3xl mx-auto">
        <div className="flex items-end justify-between mb-8 gap-4">
          <div>
            <span className="section-eyebrow">My links</span>
            <h1 className="font-display text-[28px] sm:text-[32px] font-bold tracking-[-0.02em] text-ink leading-tight">
              Saved links
            </h1>
            <p className="text-ink-muted text-[13px] mt-1">
              <span className="font-mono text-ink">{links.length}</span>{' '}
              {links.length === 1 ? 'link' : 'links'} stored locally in this browser
            </p>
          </div>
          <Link to="/app" className="btn-primary shrink-0">
            + New link
          </Link>
        </div>

        {links.length === 0 ? (
          <div className="studio-panel text-center py-14 px-6">
            <p className="text-ink-muted text-[14px] mb-3">No links saved yet.</p>
            <Link to="/app" className="text-[13px] font-mono text-brand-500 hover:text-brand-600 transition-colors">
              create your first short link →
            </Link>
          </div>
        ) : (
          <div className="space-y-2.5">
            {links.map((link) => (
              <LinkCard
                key={link.short_code}
                link={link}
                onUpdate={updateLocalLink}
                onDelete={removeLink}
              />
            ))}
          </div>
        )}

        <div className="mt-8 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] font-mono text-ink-dim">
          <p>
            Links and owner tokens live only in localStorage — clearing browser data removes them.
          </p>
          <Link to="/admin/dlq" className="hover:text-brand-500 transition-colors shrink-0">
            admin DLQ &amp; resilience →
          </Link>
        </div>
      </div>
    </main>
  );
}
