import tbilisiHero from "@/assets/tbilisi-hero-v5.jpg";
import romeHeroV1 from "@/assets/rome-hero-v1.jpg";

/**
 * Curated destination catalogue — slimmed.
 *
 * History: this used to power three things:
 *  1. The Home hero rotation + featured tours strip
 *  2. The standalone /destination/$slug landing pages (with their
 *     "near you" cards, collection filters, full FeaturedTour arrays)
 *  3. The selected-destination pill ("Where next? Tbilisi, Georgia")
 *     with geolocation-based auto-detect.
 *
 * In the pre-Capacitor cleanup we deleted the entire /destination/$slug
 * UI (DestinationScreen.tsx, NearYouCard.tsx, destination.$slug.tsx)
 * since the home page now sends users straight to /results?q=city —
 * the per-destination landing page was orphaned. That removed the
 * need for FeaturedTour[], Collection metadata, searchDestinations(),
 * destinationsByCollection() and a dozen unused hero image imports.
 *
 * What remains: a compact list of cities the app cares about, with
 * lat/lng for `nearestDestination`, hero URL for the 5 cities in the
 * Home hero rotation, and the lookup helpers HomeScreen +
 * destinationStore + useSelectedDestination still need.
 */

export type Destination = {
  slug: string;
  city: string;
  country: string;
  /**
   * Cinematic hero image — present only for cities in the Home hero
   * rotation. Other cities exist purely for nearest-city geolocation
   * lookup and don't need an image (they'd never be shown).
   */
  hero?: string;
  /** Latitude / longitude — used to find the nearest city via geolocation. */
  lat: number;
  lng: number;
};

/**
 * The 5 cities Beka picked for the Home hero rotation
 * (Tbilisi → Paris → Rome → Bangkok → London) carry full hero images.
 * The remaining cities are kept purely so `nearestDestination`
 * resolves to a sensible "Where next?" pill for users sitting in
 * Istanbul, Kyoto, Lisbon, etc. — they never render visually.
 *
 * Tbilisi and Rome ship local /assets so the launch screen of the
 * default city doesn't depend on the network. The others use our own
 * /images/cities/*.jpg (the same files cityHeroPhotos.ts uses).
 *
 * Beka 2026-12-13: they used to point at images.unsplash.com. The
 * Istanbul one was the most frequent "Failed to load img / link" row on
 * the dashboard (several devices, app and web): Unsplash is blocked or
 * slow on some networks, and React's SSR preloads the hero <img> with a
 * <link>, so one blocked host meant two error rows and an empty slide.
 * Nothing on the home screen loads from a third-party image host now.
 */
export const DESTINATIONS: Destination[] = [
  // ─── Hero rotation cities (have hero images) ────────────────────
  { slug: "tbilisi", city: "Tbilisi", country: "Georgia", hero: tbilisiHero, lat: 41.7151, lng: 44.8271 },
  { slug: "rome", city: "Rome", country: "Italy", hero: romeHeroV1, lat: 41.9028, lng: 12.4964 },
  {
    slug: "paris",
    city: "Paris",
    country: "France",
    hero: "/images/cities/paris.jpg",
    lat: 48.8566,
    lng: 2.3522,
  },
  {
    slug: "bangkok",
    city: "Bangkok",
    country: "Thailand",
    hero: "/images/cities/bangkok.jpg",
    lat: 13.7563,
    lng: 100.5018,
  },
  {
    slug: "london",
    city: "London",
    country: "United Kingdom",
    hero: "/images/cities/london.jpg",
    lat: 51.5074,
    lng: -0.1278,
  },

  // Istanbul promoted into the Home hero rotation per Beka's spec
  // (Tbilisi → Rome → Istanbul). Hero: Sultanahmet + the Bosphorus at
  // golden hour, self-hosted (was a Galata Tower photo on Unsplash).
  {
    slug: "istanbul",
    city: "Istanbul",
    country: "Türkiye",
    hero: "/images/cities/istanbul.jpg",
    lat: 41.0082,
    lng: 28.9784,
  },

  // ─── Non-hero cities (nearest-city lookup only, no hero image) ──
  // These exist so a user in, say, Lisbon doesn't get auto-detected
  // to Tbilisi just because that's the only city we know about.
  // If you add an image for one of these, just attach a `hero` field
  // and add the slug to HomeScreen's HERO_ROTATION array.
  { slug: "kyoto", city: "Kyoto", country: "Japan", lat: 35.0116, lng: 135.7681 },
  { slug: "lisbon", city: "Lisbon", country: "Portugal", lat: 38.7223, lng: -9.1393 },
  { slug: "marrakech", city: "Marrakech", country: "Morocco", lat: 31.6295, lng: -7.9811 },
  { slug: "cusco", city: "Cusco", country: "Peru", lat: -13.5319, lng: -71.9675 },
  { slug: "prague", city: "Prague", country: "Czechia", lat: 50.0755, lng: 14.4378 },
  { slug: "cairo", city: "Cairo", country: "Egypt", lat: 30.0444, lng: 31.2357 },
  { slug: "athens", city: "Athens", country: "Greece", lat: 37.9838, lng: 23.7275 },
  { slug: "edinburgh", city: "Edinburgh", country: "Scotland", lat: 55.9533, lng: -3.1883 },
  { slug: "varanasi", city: "Varanasi", country: "India", lat: 25.3176, lng: 82.9739 },
];

/* ─── Lookups ────────────────────────────────────────────────────── */

export function getDestination(slug: string): Destination | undefined {
  return DESTINATIONS.find((d) => d.slug === slug);
}

/** Great-circle distance (km) — accurate enough for "nearest city". */
export function distanceKm(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371;
  const toRad = (v: number) => (v * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function nearestDestination(coords: { lat: number; lng: number }): Destination {
  let best = DESTINATIONS[0];
  let bestD = distanceKm(coords, best);
  for (const d of DESTINATIONS) {
    const dd = distanceKm(coords, d);
    if (dd < bestD) {
      bestD = dd;
      best = d;
    }
  }
  return best;
}

/** Default destination shown before geolocation resolves / on first launch. */
export const DEFAULT_DESTINATION_SLUG = "tbilisi";
