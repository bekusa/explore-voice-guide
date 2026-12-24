import { SocialLinks } from "@/components/SocialLinks";

/**
 * Operator line (Beka 2026-12-22, for Apple's review of the site). Plain
 * text rendered in the server HTML of every page — no script needed to
 * see it. English on purpose: it names the legal entity.
 */
export const LEGAL_LINE = "Lokali is operated by Bekus LLC, a Wyoming limited liability company.";

export function LegalLine({ className = "" }: { className?: string }) {
  return (
    <p className={`text-center text-[9px] leading-[12px] text-muted-foreground/70 ${className}`}>{LEGAL_LINE}</p>
  );
}

/** "About" block at the bottom of the Profile (Settings) page. */
export function AboutSection() {
  return (
    <section aria-labelledby="about-lokali" className="mx-6 mt-8 border-t border-border pt-4">
      <h2 id="about-lokali" className="text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
        About
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">{LEGAL_LINE}</p>
      <SocialLinks className="mt-3" />
    </section>
  );
}
