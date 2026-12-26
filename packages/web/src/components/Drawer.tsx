import { useEffect, type ReactNode } from 'react';
import { Icon } from './Icon.js';

/**
 * A panel that slides in from the right for a form.
 *
 * Adding a lead, recording numbers and correcting a team member all happen
 * here, so the screen behind stays where it was and the owner can see what
 * they are adding to.
 */
export function Drawer({
  open,
  title,
  subtitle,
  wide,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  /** For something to read rather than a form to fill in. */
  wide?: boolean;
  onClose(): void;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="drawer-wrap" onMouseDown={onClose}>
      <aside
        className={wide ? 'drawer wide' : 'drawer'}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <header className="drawer-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button className="iconbtn" onClick={onClose} aria-label="Close">
            <Icon name="close" />
          </button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
    </div>
  );
}
