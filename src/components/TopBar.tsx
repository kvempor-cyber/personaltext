import { Check, Link2 } from 'lucide-react';
import { useState } from 'react';
import type { ItemKind } from '../shared/protocol';

export type KindFilter = 'all' | ItemKind;

interface TopBarProps {
  activeFilter: KindFilter;
  onFilterChange: (next: KindFilter) => void;
  onCopyLink: () => Promise<boolean>;
}

const FILTERS: { id: KindFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'text', label: 'Text' },
  { id: 'image', label: 'Images' },
  { id: 'file', label: 'Files' },
];

export function TopBar({ activeFilter, onFilterChange, onCopyLink }: TopBarProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await onCopyLink();
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    }
  };

  return (
    <header className="sticky top-0 z-30 border-b border-[#E6E4DF] bg-[#F7F6F3]/95 backdrop-blur-sm">
      <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-4 px-4 sm:gap-8 sm:px-6 lg:px-8">
        {/* Zone 1: Brand wordmark */}
        <a
          href="/"
          className="font-display text-lg font-semibold tracking-tight text-[#1C1B19] whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A]"
        >
          Passnote
        </a>

        {/* Zone 2: Clean text filter links (desktop/tablet) */}
        <nav
          aria-label="Filter shared items"
          className="hidden items-center gap-6 md:flex"
        >
          {FILTERS.map((filter) => {
            const isActive = activeFilter === filter.id;
            return (
              <button
                key={filter.id}
                type="button"
                aria-pressed={isActive}
                onClick={() => onFilterChange(filter.id)}
                className={`relative py-1.5 text-sm font-medium whitespace-nowrap shrink-0 transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#2F5D4A] ${
                  isActive
                    ? 'text-[#1C1B19]'
                    : 'text-[#625F59] hover:text-[#1C1B19]'
                }`}
              >
                {filter.label}
                {isActive && (
                  <span
                    aria-hidden="true"
                    className="absolute inset-x-0 -bottom-[13px] h-[2px] bg-[#2F5D4A]"
                  />
                )}
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action */}
        <div className="shrink-0">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex min-h-[38px] items-center gap-2 rounded-lg bg-[#2F5D4A] px-3.5 py-2 text-xs font-medium text-white whitespace-nowrap shrink-0 transition-colors duration-150 hover:bg-[#244A3B] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2F5D4A] sm:px-4 sm:text-sm"
          >
            {copied ? (
              <>
                <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Link Copied</span>
              </>
            ) : (
              <>
                <Link2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>Copy Room Link</span>
              </>
            )}
          </button>
        </div>
      </div>
    </header>
  );
}
