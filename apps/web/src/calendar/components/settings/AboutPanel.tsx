import { settings } from "@musubi/i18n/areas/settings";
import { useText } from "@musubi/i18n/react";
import { ExternalLink, FileText, Heart, LifeBuoy, MessageSquare, Shield } from "lucide-react";
import { useRef, useState } from "react";
import musubiPackage from "../../../../../../package.json";
import { RowAction } from "~/components/ui/row";
import { SettingsSection } from "~/components/ui/settings-section";
import { developerModeEnabled, registerClick, setDeveloperMode, type ClickState } from "~/diagnostics/developer-mode";
import { DiagnosticsSection } from "../DiagnosticsSection";

const FEEDBACK_URL = "https://feedback.musubi.pro/";
const KOFI_URL = "https://ko-fi.com/frgtn";
const PRIVACY_URL = "https://musubi.pro/privacy/";
const TERMS_URL = "https://musubi.pro/terms/";

function openExternal(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

function openProblemReport() {
  // i18n-english: we read the report.
  const body = [
    `Musubi web ${musubiPackage.version}`,
    `Server: ${window.location.origin}`,
    `Browser: ${navigator.userAgent}`,
    "",
    "What happened?",
    "",
  ].join("\n");
  window.location.href = `mailto:hello@f-tuma.dev?subject=${encodeURIComponent(
    "Musubi problem report", // i18n-english: we read it.
  )}&body=${encodeURIComponent(body)}`;
}

const external = <ExternalLink aria-hidden="true" className="size-4 text-muted-foreground" />;

/** Help, feedback, the legal pages and the version — and, for developers, diagnostics. */
export function AboutPanel({ remindersLoaded }: { remindersLoaded: boolean }) {
  const t = useText(settings);
  /**
   * Ten clicks on the version row show diagnostics; ten more hide them. Hidden
   * by default because a Diagnostics group in a calendar app is a group every
   * user reads past forever, for a screen almost none of them want.
   *
   * The row is a real button — a div with a click handler is a control no
   * keyboard can reach — but it loses the chevron, which would give the
   * gesture away. Its focus ring stays.
   */
  const [developer, setDeveloper] = useState(developerModeEnabled);
  const clicks = useRef<ClickState>({ count: 0, lastAt: 0 });

  const clickVersion = () => {
    const next = registerClick(clicks.current, Date.now(), developer);
    clicks.current = { count: next.count, lastAt: next.lastAt };
    if (next.toggled === null) return;
    setDeveloper(next.toggled);
    setDeveloperMode(next.toggled);
  };

  return (
    <>
      <SettingsSection title={t("about.title")} help={t("about.help")}>
        <RowAction icon={<MessageSquare />} label={t("about.feedback")} showChevron={false} trailing={external} onClick={() => openExternal(FEEDBACK_URL)} />
        <RowAction icon={<LifeBuoy />} label={t("about.report")} showChevron={false} onClick={openProblemReport} />
        <RowAction icon={<Heart />} label={t("about.support")} showChevron={false} trailing={external} onClick={() => openExternal(KOFI_URL)} />
      </SettingsSection>

      <SettingsSection title={t("about.legal")}>
        <RowAction icon={<Shield />} label={t("about.privacy")} showChevron={false} trailing={external} onClick={() => openExternal(PRIVACY_URL)} />
        <RowAction icon={<FileText />} label={t("about.terms")} showChevron={false} trailing={external} onClick={() => openExternal(TERMS_URL)} />
        <RowAction label={t("about.version")} showChevron={false} value={musubiPackage.version} onClick={clickVersion} />
      </SettingsSection>

      {developer ? <DiagnosticsSection remindersLoaded={remindersLoaded} /> : null}
    </>
  );
}
