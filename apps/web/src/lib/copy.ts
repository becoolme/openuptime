import { toast } from "@openuptime/ui/toast";
import { t } from "./i18n";

/** Copies text and says so when the browser refuses (plain HTTP, denied permission) instead of failing silently. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    toast(t("Couldn't copy. Select the text and copy it by hand."), "err");
    return false;
  }
}
