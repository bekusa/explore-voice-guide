import { createFileRoute, redirect } from "@tanstack/react-router";

/**
 * /credits -> /about/photo-credits.html
 *
 * Short address of the photo-credits page. Every reel caption ends with
 * "Photo credits: lokali.travel/credits", so it has to open.
 *
 * `public/_redirects` has a rule for it, but nothing reads that file on this
 * deploy (see blog.tsx), so the address returned 404 until this route.
 *
 * 302, because the target page may move later.
 */
export const Route = createFileRoute("/credits")({
  beforeLoad: () => {
    throw redirect({ href: "/about/photo-credits.html", statusCode: 302 });
  },
});
