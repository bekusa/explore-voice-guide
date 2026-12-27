import { pageAfterSignIn } from "@/lib/afterSignIn";
import { createFileRoute, useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { Search, Check, Play, Loader2, ArrowRight, ArrowLeft } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { LANGUAGES, getPreviewPhrase, type Language } from "@/lib/languages";
import {
  azureVoicesForLanguage,
  defaultVoiceFor,
  type AzureVoice,
} from "@/lib/azureVoices";
import { clearVoicePreviewCache, playVoicePreview } from "@/lib/voicePreview";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { translateUiKeyFor, useT } from "@/hooks/useT";
import { setStoredLang } from "@/lib/i18n";

export const Route = createFileRoute("/onboarding")({
  head: () => ({
    meta: [
      { title: "Choose your language · Lokali" },
      {
        name: "description",
        content: "Pick your preferred language and narrator voice for personalized audio guides.",
      },
    ],
  }),
  component: OnboardingPage,
});

type Step = "language" | "voice";

function OnboardingPage() {
  const navigate = useNavigate();
  const router = useRouter();
  const t = useT();

  const [step, setStep] = useState<Step>("language");
  const [query, setQuery] = useState("");
  const [selectedLang, setSelectedLang] = useState<Language | null>(null);
  // Azure voice NAME (e.g. "ka-GE-EkaNeural") — the value we save to
  // profiles.preferred_voice and send to /api/tts. Previously we
  // stored a browser SpeechSynthesisVoice URI that had no relationship
  // to the cloud-rendered audio the user actually heard.
  const [selectedVoice, setSelectedVoice] = useState<string | null>(null);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [userId, setUserId] = useState<string | null>(null);
  const [checking, setChecking] = useState(true);

  // Guard: must be signed in; skip if profile already has a language.
  useEffect(() => {
    let active = true;
    (async () => {
      const { data: sessionData } = await supabase.auth.getSession();
      const session = sessionData.session;
      if (!session) {
        navigate({ to: "/auth" });
        return;
      }
      if (!active) return;
      setUserId(session.user.id);

      const { data: profile } = await supabase
        .from("profiles")
        .select("preferred_language, preferred_voice")
        .eq("user_id", session.user.id)
        .maybeSingle();

      if (profile?.preferred_language && profile?.preferred_voice) {
        router.history.push(pageAfterSignIn());
        return;
      }
      setChecking(false);
    })();
    return () => {
      active = false;
    };
  }, [navigate]);

  const filteredLangs = useMemo(() => {
    if (!query.trim()) return LANGUAGES;
    const q = query.toLowerCase();
    return LANGUAGES.filter(
      (l) =>
        l.name.toLowerCase().includes(q) ||
        l.native.toLowerCase().includes(q) ||
        l.code.toLowerCase().includes(q),
    );
  }, [query]);

  const matchingVoices = useMemo<AzureVoice[]>(
    () => (selectedLang ? azureVoicesForLanguage(selectedLang.code) : []),
    [selectedLang],
  );

  // When the user changes language (e.g. goes back to step 1 and
  // picks a different one), drop any voice picked under the previous
  // language. Otherwise the stale name (`ka-GE-EkaNeural`) sticks
  // around in state while the voice list is showing the new
  // language's voices — the auto-select effect below sees
  // `!selectedVoice === false` and bails, leaving nothing actually
  // selected. Beka caught this: "ქართული ვოისები მომცა ასარჩევად"
  // after switching from Georgian to English.
  useEffect(() => {
    setSelectedVoice(null);
  }, [selectedLang]);

  // Auto-select first voice (female by our catalog ordering) when
  // arriving at the voice step, so we always have a saveable value
  // even if the user skips the preview entirely.
  useEffect(() => {
    if (step === "voice" && matchingVoices.length > 0 && !selectedVoice) {
      const def = defaultVoiceFor(selectedLang?.code ?? "");
      if (def) setSelectedVoice(def.name);
    }
  }, [step, matchingVoices, selectedVoice, selectedLang]);

  // Free preview blob URLs when leaving the onboarding flow.
  useEffect(() => () => clearVoicePreviewCache(), []);

  const handleContinue = () => {
    if (!selectedLang) return;
    setStep("voice");
  };

  const handleFinish = async () => {
    if (!userId || !selectedLang) return;
    setSaving(true);
    try {
      const voiceToSave =
        selectedVoice ?? defaultVoiceFor(selectedLang.code)?.name ?? "browser-default";
      // UPSERT, not UPDATE. The `handle_new_user` trigger normally
      // creates a profile row at signup time, but on the new project
      // (`dwyajguhgyjbgkpzjaln`) we've seen the row be missing on
      // first finish — either the trigger didn't ship in the new
      // migrations or it raced. Upserting makes the call self-healing:
      // INSERT when the row is absent, UPDATE when it exists. Both
      // RLS policies allow it (insert/update both gate on
      // auth.uid() = user_id) so the surface area stays the same.
      const { error } = await supabase.from("profiles").upsert(
        {
          user_id: userId,
          preferred_language: selectedLang.code,
          preferred_voice: voiceToSave,
        },
        { onConflict: "user_id" },
      );

      if (error) throw error;
      // Beka 2026-10-31: "ენა ვერ შევცვალე, რამდენჯერმე მომიწია
      // ცვლილება რომ დაემახსოვრებინა". Onboarding saved the choice to
      // the PROFILE only. The UI reads the DEVICE (tg.lang, "the device
      // wins" — see useUiLang), so after onboarding the app stayed in
      // English, and /language then showed the profile's language as
      // already ticked, so tapping it did nothing. Store it on the
      // device too, before the toast, so the toast is in that language.
      setStoredLang(selectedLang.code);
      const [allSet, allSetDesc] = await Promise.all([
        translateUiKeyFor(selectedLang.code, "toast.allSet"),
        translateUiKeyFor(selectedLang.code, "toast.allSetDesc"),
      ]);
      toast.success(allSet, { description: allSetDesc });
      router.history.push(pageAfterSignIn());
    } catch (err) {
      // Surface the Supabase error code in the toast so the next
      // failure round we can tell RLS (42501) from FK (23503) from
      // unique-violation (23505) at a glance instead of guessing.
      type SupaErr = { message?: string; code?: string; details?: string };
      const e = err as SupaErr;
      const msg = e?.message ?? t("toast.couldNotSave");
      const detail = e?.code ? `${msg} [${e.code}]` : msg;
      // Console-log the full error too — Beka can paste from devtools
      // if the toast description isn't enough.
      console.error("[onboarding] profile upsert failed", err);
      toast.error(t("toast.setupFailed"), { description: detail });
    } finally {
      setSaving(false);
    }
  };

  // Voice preview now goes through Azure (via /api/tts) so the user
  // actually hears the cloud voice they're about to commit to —
  // previously the preview used browser SpeechSynthesis (a different
  // catalog entirely), so the sample sounded nothing like the real
  // narration.
  const previewVoice = async (voiceName: string) => {
    if (!selectedLang) return;
    setPreviewingVoice(voiceName);
    try {
      await playVoicePreview({
        voice: voiceName,
        language: selectedLang.code,
        phrase: getPreviewPhrase(selectedLang.code),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      toast.error(t("toast.couldNotLoadGuide"), {
        description: msg || t("toast.tryAgainPlease"),
      });
    } finally {
      setPreviewingVoice(null);
    }
  };

  if (checking) {
    return (
      <div className="grid min-h-[100dvh] place-items-center bg-background text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] w-full bg-background text-foreground">
      <div className="mx-auto flex min-h-[100dvh] w-full max-w-md flex-col px-6 pt-safe pb-safe">
        {/* Step indicator */}
        <div className="mb-8 flex items-center gap-2">
          <span
            className={`h-1 flex-1 rounded-full transition-smooth ${
              step === "language" ? "bg-primary" : "bg-primary/40"
            }`}
          />
          <span
            className={`h-1 flex-1 rounded-full transition-smooth ${
              step === "voice" ? "bg-primary" : "bg-border"
            }`}
          />
        </div>

        {step === "language" ? (
          <LanguageStep
            query={query}
            setQuery={setQuery}
            languages={filteredLangs}
            selected={selectedLang}
            setSelected={setSelectedLang}
            onContinue={handleContinue}
            t={t}
          />
        ) : (
          <VoiceStep
            language={selectedLang!}
            voices={matchingVoices}
            selectedVoice={selectedVoice}
            setSelectedVoice={setSelectedVoice}
            onPreview={previewVoice}
            previewingVoice={previewingVoice}
            onBack={() => setStep("language")}
            onFinish={handleFinish}
            saving={saving}
            t={t}
          />
        )}
      </div>
    </div>
  );
}

/* ---------- Step 1: Language ---------- */

function LanguageStep({
  query,
  setQuery,
  languages,
  selected,
  setSelected,
  onContinue,
  t,
}: {
  query: string;
  setQuery: (q: string) => void;
  languages: Language[];
  selected: Language | null;
  setSelected: (l: Language) => void;
  onContinue: () => void;
  t: ReturnType<typeof useT>;
}) {
  return (
    <>
      <div className="mb-6">
        <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-primary">
          {t("onb.step1")}
        </span>
        <h1 className="mt-3 font-display text-[2.25rem] font-medium leading-[1.05]">
          {t("onb.chooseLang")}
        </h1>
        <p className="mt-3 text-[13px] leading-relaxed text-muted-foreground">
          {t("onb.voiceHelp")}
        </p>
      </div>

      <div className="mb-4 flex items-center gap-3 rounded-full border border-border bg-card px-5 py-3">
        <Search className="h-4 w-4 text-muted-foreground" strokeWidth={2.2} />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("onb.searchLang")}
          className="border-0 bg-transparent shadow-none p-0 h-auto text-[13px] focus-visible:ring-0"
        />
      </div>

      <div className="-mx-2 flex-1 overflow-y-auto px-2 pb-32 scrollbar-hide">
        <ul className="flex flex-col gap-2">
          {languages.map((l) => {
            const active = selected?.code === l.code;
            return (
              <li key={l.code}>
                <button
                  onClick={() => setSelected(l)}
                  className={`group flex w-full items-center gap-3 rounded-2xl border px-4 py-3 text-left transition-smooth ${
                    active
                      ? "border-primary/60 bg-primary/10"
                      : "border-border bg-card hover:border-primary/30"
                  }`}
                >
                  <span className="text-[22px] leading-none">{l.flag}</span>
                  <span className="flex flex-1 flex-col leading-tight">
                    <span className="text-[14px] font-semibold text-foreground">{l.native}</span>
                    <span className="text-[11px] text-muted-foreground">{l.name}</span>
                  </span>
                  {active && (
                    <span className="grid h-6 w-6 place-items-center rounded-full bg-primary text-primary-foreground">
                      <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
                    </span>
                  )}
                </button>
              </li>
            );
          })}
          {languages.length === 0 && (
            <li className="py-8 text-center text-[13px] text-muted-foreground">
              {t("set.noLanguagesMatch")} "{query}"
            </li>
          )}
        </ul>
      </div>

      {/* Sticky CTA — wrapping in an outer fixed shell + inner
          max-w-md container centers the bar on the desktop preview
          to match the language list above it. The original markup
          used `fixed left-0 right-0` which spans the entire desktop
          viewport (Beka caught the gold gradient stretching across
          the whole screen on the onboarding shot). The list itself
          is `mx-auto max-w-md`, so anchoring the CTA to the same
          column keeps the desktop preview honest while still giving
          a full-width bottom bar on real mobile (max-w-md = 448px
          is wider than every phone viewport, so the bar takes 100%
          on mobile naturally). */}
      <div className="fixed inset-x-0 bottom-0 z-30">
        <div className="mx-auto w-full max-w-md border-t border-border bg-background/95 px-6 py-4 pb-safe backdrop-blur-xl">
          <button
            disabled={!selected}
            onClick={onContinue}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-gold text-[14px] font-semibold text-primary-foreground shadow-glow transition-smooth hover:scale-[1.01] disabled:opacity-40 disabled:hover:scale-100"
          >
            {t("onb.continue")} <ArrowRight className="h-4 w-4" />
          </button>
        </div>
      </div>
    </>
  );
}

/* ---------- Step 2: Voice ---------- */

function VoiceStep({
  language,
  voices,
  selectedVoice,
  setSelectedVoice,
  onPreview,
  previewingVoice,
  onBack,
  onFinish,
  saving,
  t,
}: {
  language: Language;
  voices: AzureVoice[];
  selectedVoice: string | null;
  setSelectedVoice: (name: string) => void;
  /** Trigger Azure preview for a specific voice. The handler returns
   *  a promise so the card can show a loader while audio fetches. */
  onPreview: (voiceName: string) => void | Promise<void>;
  /** Voice name currently fetching/playing (drives the loader in its
   *  card). Single voice at a time — `playVoicePreview` halts any
   *  prior preview when a new one starts. */
  previewingVoice: string | null;
  onBack: () => void;
  onFinish: () => void;
  saving: boolean;
  t: ReturnType<typeof useT>;
}) {
  return (
    <>
      <button
        onClick={onBack}
        className="mb-6 inline-flex items-center gap-2 self-start text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground transition-smooth hover:text-foreground"
      >
        <ArrowLeft className="h-3.5 w-3.5" /> {t("onb.back")}
      </button>

      <div className="mb-6">
        <span className="text-[10px] font-semibold uppercase tracking-[0.22em] text-primary">
          {t("onb.step2")}
        </span>
        <h1 className="mt-3 font-display text-[2.25rem] font-medium leading-[1.05]">
          {t("onb.pickVoice")}
        </h1>
        <p className="mt-3 text-[13px] leading-relaxed text-muted-foreground">
          {language.flag} {language.native} ·{" "}
          {voices.length === 1
            ? t("onb.voiceCountOne", { n: voices.length })
            : t("onb.voiceCountMany", { n: voices.length })}
        </p>
      </div>

      <div className="-mx-2 flex-1 overflow-y-auto px-2 pb-32 scrollbar-hide">
        {voices.length === 0 ? (
          <div className="rounded-2xl border border-border bg-card p-5">
            <p className="text-[13px] text-foreground">{t("onb.noNativeVoice")}</p>
            <p className="mt-2 text-[12px] text-muted-foreground">
              <span className="font-semibold">{language.native}</span>
            </p>
          </div>
        ) : (
          <ul className="flex flex-col gap-2">
            {voices.map((v) => {
              const active = selectedVoice === v.name;
              const previewing = previewingVoice === v.name;
              return (
                <li key={v.name}>
                  <div
                    className={`flex w-full items-center gap-3 rounded-2xl border px-4 py-3 transition-smooth ${
                      active
                        ? "border-primary/60 bg-primary/10"
                        : "border-border bg-card hover:border-primary/30"
                    }`}
                  >
                    <button
                      onClick={() => setSelectedVoice(v.name)}
                      className="flex flex-1 items-center gap-3 text-left"
                    >
                      <span className="flex flex-1 flex-col leading-tight">
                        <span className="text-[14px] font-semibold text-foreground">
                          {v.display}
                        </span>
                        {/* Beka 2026-10-31: "ენებზე აწერია ქლაუდი … ყველა ენაზე
                            ამოუშალე". Settings dropped the "· Cloud" suffix on
                            2026-10-03; this onboarding copy of the list still
                            had it. Gender alone, same as settings.tsx. */}
                        <span className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                          {v.gender === "female" ? t("voice.female") : t("voice.male")}
                        </span>
                      </span>
                      {active && (
                        <span className="grid h-6 w-6 place-items-center rounded-full bg-primary text-primary-foreground">
                          <Check className="h-3.5 w-3.5" strokeWidth={2.5} />
                        </span>
                      )}
                    </button>
                    {/* Per-voice preview button — replaces the single
                        bottom Preview button, since the user usually
                        wants to A/B between two voices and the old
                        layout needed an extra round-trip (pick → tap
                        global preview → pick again). */}
                    <button
                      onClick={() => onPreview(v.name)}
                      disabled={previewing}
                      aria-label={t("onb.previewVoice")}
                      className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-border bg-background text-foreground transition-smooth hover:border-primary/40 disabled:opacity-60"
                    >
                      {previewing ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Play className="h-3.5 w-3.5 fill-current" />
                      )}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Sticky CTA — see LanguageStep above for the rationale on
          the wrap. Same pattern: outer fixed shell + inner max-w-md
          column so the bar matches the page's 448px desktop layout
          and goes full-bleed on every real mobile viewport. */}
      <div className="fixed inset-x-0 bottom-0 z-30">
        <div className="mx-auto w-full max-w-md border-t border-border bg-background/95 px-6 py-4 pb-safe backdrop-blur-xl">
          <button
            onClick={onFinish}
            disabled={saving}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-gradient-gold text-[14px] font-semibold text-primary-foreground shadow-glow transition-smooth hover:scale-[1.01] disabled:opacity-60 disabled:hover:scale-100"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : t("onb.beginCta")}
          </button>
        </div>
      </div>
    </>
  );
}
