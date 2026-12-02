import { Link } from 'react-router-dom';
import HeroShortener from './HeroShortener';
import { useLocalLinks } from '../../hooks/useLocalLinks';

const HIGHLIGHTS = [
  { num: '01', text: 'Sub-millisecond cache lookups via Redis' },
  { num: '02', text: 'Custom aliases and optional link expiration' },
  { num: '03', text: 'Private token-gated click & device analytics' },
];

export default function Hero() {
  const { links } = useLocalLinks();

  return (
    <section className="min-h-[calc(100vh-4rem)] flex items-center py-12 sm:py-16">
      <div className="max-w-5xl mx-auto px-6 w-full grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
        {/* Left: Editorial Pitch */}
        <div className="lg:col-span-5 space-y-6 animate-fade-up">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-surface-elevated border border-surface-line text-[11px] font-mono text-ink-muted">
            <span className="w-1.5 h-1.5 rounded-full bg-accent-green" />
            Redis + Postgres URL Shortener
          </div>

          <h1 className="font-display text-[38px] sm:text-[46px] font-bold tracking-[-0.03em] leading-[1.06] text-ink">
            Short links,{' '}
            <span className="text-brand-500">built to move.</span>
          </h1>

          <p className="text-[15px] text-ink-muted leading-relaxed max-w-md">
            Paste any long URL, customize the slug if you need one, and share an
            instant redirect with clean click analytics.
          </p>

          <ul className="space-y-2.5 pt-2 border-t border-surface-line">
            {HIGHLIGHTS.map((item) => (
              <li key={item.num} className="flex items-center gap-3 text-[13px] text-ink-muted">
                <span className="font-mono text-[11px] font-medium text-brand-500">
                  {item.num}
                </span>
                <span>{item.text}</span>
              </li>
            ))}
          </ul>

          {links.length > 0 && (
            <div className="pt-1">
              <Link
                to="/dashboard"
                className="inline-flex items-center gap-1.5 text-[13px] font-medium text-ink hover:text-brand-500 transition-colors"
              >
                <span>View saved links ({links.length})</span>
                <span aria-hidden="true">→</span>
              </Link>
            </div>
          )}
        </div>

        {/* Right: Interactive Shortener Studio */}
        <div className="lg:col-span-7 animate-fade-up">
          <HeroShortener />
        </div>
      </div>
    </section>
  );
}
