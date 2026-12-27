import { forwardRef } from 'react';
import { ThemeSelector } from '@librechat/client';
import type { CSSProperties, ReactNode } from 'react';
import HelixBackground from '~/components/HelixBackground';
import { UpdateSignIn } from '~/components/Update';
import { cn } from '~/utils';

/** OmicsBase: the card behind the column, drawn outside it so the column keeps its own width. */
const CARD =
  "before:border-border-light/60 before:bg-surface-primary/80 relative isolate before:absolute before:-inset-5 before:-z-10 before:rounded-xl before:border before:shadow-sm before:backdrop-blur-sm before:content-['']";

/**
 * The page every auth screen sits on: one centered 360px column on the page background, with the
 * theme selector in the corner. Without `top` the column is centered in the viewport; the auth
 * layout passes one so a screen keeps its place while its content loads. OmicsBase draws its aurora
 * and helix behind it.
 */
const AuthShell = forwardRef<
  HTMLDivElement,
  { children: ReactNode; top?: string; banner?: ReactNode; footer?: ReactNode }
>(function AuthShell({ children, top, banner, footer }, ref) {
  return (
    <div className="bg-presentation relative flex min-h-screen flex-col overflow-hidden">
      <div className="omicsbase-aurora" aria-hidden="true">
        <div className="omicsbase-aurora-glow" />
        <div className="omicsbase-aurora-vignette" />
      </div>
      <HelixBackground />
      <div className="relative z-[1] flex min-h-screen flex-col">
        {banner}
        <UpdateSignIn />
        <main
          className={cn(
            'flex grow flex-col items-center px-6 pb-16',
            top == null ? 'justify-center pt-16' : 'justify-start pt-(--auth-top)',
          )}
          style={top == null ? undefined : ({ '--auth-top': top } as CSSProperties)}
        >
          <div ref={ref} className={cn('flex w-full max-w-90 flex-col items-center gap-8', CARD)}>
            {children}
          </div>
        </main>
        {footer}
        <div className="absolute inset-s-0 bottom-0 md:m-4">
          <ThemeSelector />
        </div>
      </div>
    </div>
  );
});

export default AuthShell;
