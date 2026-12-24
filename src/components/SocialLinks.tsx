/**
 * Lokali's social pages (Beka 2026-12-24). Shown in the Profile "About"
 * block. The static /explore/ pages and the Journal get the same row from
 * public/explore/assets/lk-sheet.js (LK_SOCIAL) — keep the two lists in
 * sync. The Organization JSON-LD in routes/index.tsx lists them in sameAs.
 * Grey icons; each takes its brand colour on hover / keyboard focus.
 */
type Social = { name: string; url: string; color: string; path: string };

export const SOCIAL_LINKS: Social[] = [
  {
    name: "Facebook",
    url: "https://www.facebook.com/profile.php?id=61594728502493",
    color: "#1877F2",
    path: "M13.5 8.5V6.8c0-.8.5-1.3 1.3-1.3h1.7V2.3h-2.6c-2.8 0-4.4 1.8-4.4 4.6v1.6H7v3.3h2.5V22h4V11.8h2.8l.5-3.3h-3.3z",
  },
  {
    name: "Instagram",
    url: "https://www.instagram.com/lokali.travel",
    color: "#E4405F",
    path: "M12 7.2A4.8 4.8 0 1 0 12 16.8 4.8 4.8 0 0 0 12 7.2zm0 7.9A3.1 3.1 0 1 1 12 8.9a3.1 3.1 0 0 1 0 6.2zM17.1 5.7a1.1 1.1 0 1 0 0 2.2 1.1 1.1 0 0 0 0-2.2zM16.3 2H7.7A5.7 5.7 0 0 0 2 7.7v8.6A5.7 5.7 0 0 0 7.7 22h8.6a5.7 5.7 0 0 0 5.7-5.7V7.7A5.7 5.7 0 0 0 16.3 2zm4 14.3a4 4 0 0 1-4 4H7.7a4 4 0 0 1-4-4V7.7a4 4 0 0 1 4-4h8.6a4 4 0 0 1 4 4z",
  },
  {
    name: "TikTok",
    url: "https://www.tiktok.com/@lokali.travel",
    color: "#25F4EE",
    path: "M16.6 2h-3.4v13.4c0 1.4-1.1 2.5-2.4 2.5a2.4 2.4 0 0 1-2.4-2.4c0-1.6 1.6-2.7 3.1-2.3V9.8c-3.4-.4-6.4 2.2-6.5 5.6 0 3.2 2.4 5.8 5.5 5.9 3.3.1 6.1-2.5 6.1-5.9V8.8a7 7 0 0 0 4 1.3V6.8c-2.2-.3-3.6-1.7-4-4.8z",
  },
  {
    name: "Pinterest",
    url: "https://www.pinterest.com/lokaligeapp/",
    color: "#E60023",
    path: "M12 2a10 10 0 0 0-3.6 19.3c-.1-.8-.2-2 0-2.9l1.3-5.4s-.3-.7-.3-1.6c0-1.5.9-2.6 1.9-2.6.9 0 1.3.7 1.3 1.5 0 .9-.6 2.3-.9 3.5-.3 1 .5 1.9 1.6 1.9 1.9 0 3.3-2 3.3-4.9 0-2.6-1.8-4.4-4.5-4.4-3.1 0-4.9 2.3-4.9 4.7 0 .9.4 1.9.8 2.5l.1.3-.3 1.2c0 .2-.2.3-.4.2-1.4-.6-2.2-2.6-2.2-4.2 0-3.4 2.5-6.6 7.2-6.6 3.8 0 6.7 2.7 6.7 6.3 0 3.7-2.3 6.7-5.6 6.7-1.1 0-2.1-.6-2.5-1.2l-.7 2.6c-.2.9-.9 2.1-1.4 2.8A10 10 0 1 0 12 2z",
  },
  {
    name: "YouTube",
    url: "https://www.youtube.com/@Lokali.Travel",
    color: "#FF0000",
    path: "M21.6 7.2a2.5 2.5 0 0 0-1.8-1.8C18.2 5 12 5 12 5s-6.2 0-7.8.4A2.5 2.5 0 0 0 2.4 7.2 26 26 0 0 0 2 12a26 26 0 0 0 .4 4.8 2.5 2.5 0 0 0 1.8 1.8c1.6.4 7.8.4 7.8.4s6.2 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8A26 26 0 0 0 22 12a26 26 0 0 0-.4-4.8zM10 15V9l5.2 3z",
  },
];

export function SocialLinks({ className = "" }: { className?: string }) {
  return (
    <div className={`flex flex-wrap gap-2.5 ${className}`}>
      {SOCIAL_LINKS.map((s) => (
        <a
          key={s.name}
          href={s.url}
          target="_blank"
          rel="me noopener noreferrer"
          aria-label={`Lokali on ${s.name}`}
          title={s.name}
          style={{ ["--brand" as string]: s.color }}
          className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-border text-muted-foreground transition-colors hover:border-[var(--brand)] hover:text-[var(--brand)] focus-visible:border-[var(--brand)] focus-visible:text-[var(--brand)] focus-visible:outline-none"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true" className="h-[18px] w-[18px] fill-current">
            <path d={s.path} />
          </svg>
        </a>
      ))}
    </div>
  );
}
