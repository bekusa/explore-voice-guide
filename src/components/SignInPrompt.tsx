import { KeyRound } from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useT } from "@/hooks/useT";
import { rememberPageForSignIn } from "@/lib/afterSignIn";

/**
 * Shown to a guest where a guide or list does not exist yet and only a
 * signed-in user can have it written (server answer: 401 "signin").
 * An invitation, not an error. Beka 2026-12-27.
 */
export function SignInPrompt({ className = "" }: { className?: string }) {
  const t = useT();
  const navigate = useNavigate();
  return (
    <div className={`rounded-2xl border border-border bg-card px-5 py-6 text-center ${className}`}>
      <KeyRound className="mx-auto h-5 w-5 text-primary" aria-hidden="true" />
      <p className="mt-3 text-[15px] leading-snug text-foreground">{t("auth.createSignInTitle")}</p>
      <button
        type="button"
        onClick={() => {
          rememberPageForSignIn();
          navigate({ to: "/auth" });
        }}
        className="mt-4 inline-flex min-h-11 items-center justify-center rounded-full bg-primary px-6 text-[13px] font-semibold text-primary-foreground transition-smooth hover:opacity-90"
      >
        {t("auth.listenSignInCta")}
      </button>
    </div>
  );
}
