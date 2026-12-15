import EmptyState from "@openuptime/ui/empty-state";
import { ApiError } from "../lib/api";
import { t } from "../lib/i18n";
import { backToAll } from "../lib/nav";

export type LoadProblemKind = "not-found" | "error";

/** Detail endpoints answer 404 both when the row is absent and when the current project may not see it. */
export function loadProblemKind(error: unknown): LoadProblemKind {
  return error instanceof ApiError && error.status === 404 ? "not-found" : "error";
}

/** A load failure with a way back and a retry, instead of a skeleton that never finishes. */
export default function LoadProblem({ back, title, message, onRetry }: {
  back?: { href: string; label: string };
  title: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <>
      {back && <p className="crumb-back"><a href={back.href} className="muted" onClick={backToAll}>{back.label}</a></p>}
      <EmptyState
        title={title}
        description={<span className="err" role="alert">{message}</span>}
        action={<button type="button" className="btn primary" onClick={onRetry}>{t("Try again")}</button>}
      />
    </>
  );
}
