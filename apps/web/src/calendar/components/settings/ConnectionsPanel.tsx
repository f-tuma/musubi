import type { Language } from "@musubi/i18n";
import { settings } from "@musubi/i18n/areas/settings";
import { providerName } from "@musubi/i18n/providers";
import { useLanguage, useText } from "@musubi/i18n/react";
import {
  caldavHasFailedCalendar,
  parseInviteLink,
  providerAccessLeft,
  providerFlavor,
  type Calendar,
  type ParsedInvite,
  type ProviderAccessLeft,
} from "@musubi/types";
import { Globe, Link2, RefreshCw, Unlink } from "lucide-react";
import { type FormEvent, useRef, useState } from "react";
import type { InvitePreview as InvitePreviewData } from "~/api/contracts";
import { getFederatedInvitePreview, getInvitePreview } from "~/api/resources";
import { authClient } from "~/auth/auth-client";
import { setCaldavUnread, useCaldavUnread, type CaldavUnread } from "~/calendar/caldav-unread";
import { providerConnectionScopes, rememberProviderLink, useConnections } from "~/calendar/connections";
import { useFederatedWorkspace } from "~/calendar/federated-workspace";
import { ProviderGlyph } from "~/components/provider-glyph";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { InlineError } from "~/components/ui/inline-error";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { ItemGroup } from "~/components/ui/item";
import { Row } from "~/components/ui/row";
import { SectionLabel } from "~/components/ui/section-label";
import { SettingsSection } from "~/components/ui/settings-section";
import { useAsyncAction } from "~/lib/use-async-action";
import { AvailabilitySection } from "../AvailabilitySection";
import { CalendarDot } from "../CalendarDot";
import { AccountMark, ProviderIcon } from "../ProviderIcon";
import { APPLE_CALDAV_URL, CaldavDialog, type CaldavDraft } from "./CaldavDialog";
import { Hint } from "./hint";
import { UnreadCalendars } from "./UnreadCalendars";

export type ConnectionsPanelProps = {
  calendars: Calendar[];
  /** Why the import of a just-linked account failed, if it did. */
  importFailed?: string;
  /** A provider link is still importing its calendars, started before this opened. */
  importing?: boolean;
  onNotice: (message: string) => void;
  userId: string;
};

type ConnectedAccount = {
  accountId: string;
  flavor: string | null;
  label: string;
  provider: string;
  providerName: string;
  reconnect: boolean;
  serverUrl?: string | null;
};

const ACCESS_LINKS = {
  "https://account.live.com/consent/Manage": "microsoftPersonal",
  "https://myaccount.google.com/permissions": "google",
  "https://myapps.microsoft.com": "microsoftWork",
} as const satisfies Record<ProviderAccessLeft["links"][number]["href"], string>;

function connectedAccounts(language: Language, calendars: Calendar[]): ConnectedAccount[] {
  const map = new Map<string, ConnectedAccount>();
  for (const calendar of calendars) {
    // Federated servers have their own status source below, which remains
    // available even when a remote server cannot return its calendars.
    if (calendar.provider === "musubi") continue;
    if (!calendar.provider || !calendar.accountId) continue;
    const key = `${calendar.provider}:${calendar.accountId}`;
    const reconnect = calendar.syncStatus === "reconnect_required";
    const existing = map.get(key);
    if (existing) {
      existing.reconnect = existing.reconnect || reconnect;
      continue;
    }
    map.set(key, {
      accountId: calendar.accountId,
      flavor: providerFlavor(calendar),
      label: calendar.accountLabel ?? providerName(language, calendar),
      provider: calendar.provider,
      providerName: providerName(language, calendar),
      reconnect,
      serverUrl: calendar.serverUrl,
    });
  }
  return [...map.values()];
}

/** Outside calendars: accounts, how to add one, and shared calendars by link. */
export function ConnectionsPanel({ calendars, importFailed, importing, onNotice, userId }: ConnectionsPanelProps) {
  const t = useText(settings);
  const connections = useConnections(userId);
  const federated = useFederatedWorkspace(userId);
  const { busy: actionBusy, error, run, setError } = useAsyncAction();
  // One error at a time, shown beside the part of the panel that raised it.
  const [errorArea, setErrorArea] = useState<"accounts" | "add" | "invite">("accounts");
  const busy = actionBusy || connections.refreshing;
  const inviteInputRef = useRef<HTMLInputElement>(null);
  const [caldav, setCaldav] = useState<{ draft: CaldavDraft; trigger: HTMLElement }>();
  const [inviteValue, setInviteValue] = useState("");
  const [invite, setInvite] = useState<{ parsed: ParsedInvite; preview: InvitePreviewData }>();
  // Set by a disconnect that left Musubi's access in place at the provider.
  const [accessLeft, setAccessLeft] = useState<ProviderAccessLeft>();
  // CalDAV accounts that were connected while some of their calendars were not read.
  const unread = useCaldavUnread(userId);
  const [retryingUnread, setRetryingUnread] = useState<string>();
  const refreshButtonRef = useRef<HTMLButtonElement>(null);

  const providers = connections.capabilities.data?.syncProviders ?? [];
  const accounts = connectedAccounts(useLanguage(), calendars);
  const federatedServers = federated.data?.servers ?? [];
  const unreadLabel = (id: string) =>
    accounts.find((account) => account.provider === "caldav" && account.accountId === id)?.label ?? t("accounts.newAccount");

  async function connectSocial(provider: "google" | "microsoft") {
    // Better Auth redirects the page to the provider. Only an early error
    // returns to this panel.
    setErrorArea("add");
    await run(async () => {
      // Before the page leaves, so the version of the app that comes back knows
      // to import the calendars instead of showing an empty list.
      rememberProviderLink(provider);
      const result = await authClient.linkSocial({
        callbackURL: window.location.href,
        provider,
        scopes: providerConnectionScopes(provider, connections.capabilities.data?.googleAvailability),
      });
      if (result?.error) throw new Error(result.error.message);
    }, t("connect.failed"));
  }

  function openCaldav(draft: CaldavDraft, trigger: HTMLElement) {
    setError("");
    setCaldav({ draft, trigger });
  }

  function reconnect(account: ConnectedAccount, trigger: HTMLElement) {
    if (account.provider === "google" || account.provider === "microsoft") {
      void connectSocial(account.provider);
      return;
    }
    openCaldav(
      {
        apple: account.flavor === "apple",
        password: "",
        serverUrl: account.flavor === "apple" ? APPLE_CALDAV_URL : (account.serverUrl ?? ""),
        username: "",
      },
      trigger,
    );
  }

  async function disconnectAccount(account: ConnectedAccount) {
    setErrorArea("accounts");
    setAccessLeft(undefined);
    const disconnected = await run(async () => {
      const response = await connections.disconnectAccount({ accountId: account.accountId, provider: account.provider });
      return { left: providerAccessLeft(response) };
    }, t("accounts.disconnectFailed"));
    if (!disconnected) return;
    if (account.provider === "caldav") setCaldavUnread(userId, account.accountId, undefined);
    setAccessLeft(disconnected.left);
    onNotice(t("accounts.disconnected", { name: account.label }));
  }

  async function previewInvite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorArea("invite");
    const parsed = parseInviteLink(inviteValue, window.location.origin);
    if (!parsed) {
      setInvite(undefined);
      setError(t("invite.notALink"));
      return;
    }
    await run(async () => {
      const preview = parsed.server
        ? await getFederatedInvitePreview(parsed.server, parsed.token)
        : await getInvitePreview(parsed.token);
      setInvite({ parsed, preview });
    }, t("invite.openFailed"));
  }

  async function retryUnread({ account, failed }: CaldavUnread) {
    setErrorArea("accounts");
    setRetryingUnread(account.id);
    const checked = await run(async () => {
      const result = await connections.checkCaldavUnread(account);
      // Each calendar is judged on its own: a repaired one leaves the list,
      // one Musubi may not read stays as information.
      setCaldavUnread(userId, account.id, result.left && { account: result.left, failed: result.failed ?? failed });
      if (result.error) throw result.error;
      return result;
    }, t("unread.retryFailed"));
    setRetryingUnread(undefined);
    if (!checked) return;
    if (checked.left && (checked.failed ?? failed)) return;
    if (!checked.left) onNotice(t("unread.allRead"));
    // Try again is gone; focus stays with the accounts.
    requestAnimationFrame(() => refreshButtonRef.current?.focus());
  }

  // A refresh of every account answers success even while a calendar may not
  // be read, so each listed account is read again on its own to learn what is
  // left, also when the refresh of every account failed. One that cannot be
  // read now keeps its list.
  async function refreshAll() {
    try {
      await connections.refreshConnectedCalendars();
    } finally {
      for (const { account, failed } of unread) {
        const result = await connections.checkCaldavUnread(account).catch(() => undefined);
        if (result) setCaldavUnread(userId, account.id, result.left && { account: result.left, failed: result.failed ?? failed });
      }
    }
  }

  function focusInviteInput() {
    requestAnimationFrame(() => inviteInputRef.current?.focus());
  }

  async function acceptInvite() {
    if (!invite) return;
    setErrorArea("invite");
    const joined = await run(async () => {
      await connections.acceptInvite(invite.parsed);
      return true;
    }, t("invite.joinFailed"));
    if (joined) {
      onNotice(t("invite.joined", { name: invite.preview.name }));
      setInvite(undefined);
      setInviteValue("");
      focusInviteInput();
    }
  }

  const refreshAction = (
    <Hint label={t("accounts.refresh")}>
      <Button
        aria-label={t("accounts.refreshAll")}
        className="-my-2"
        ref={refreshButtonRef}
        disabled={busy || importing}
        loading={connections.refreshing}
        size="icon-compact"
        variant="ghost"
        onClick={() => {
          setErrorArea("accounts");
          void run(async () => {
            await refreshAll();
            onNotice(t("accounts.refreshed"));
          }, t("accounts.refreshFailed"));
        }}
      >
        <RefreshCw aria-hidden="true" strokeWidth={1.7} />
      </Button>
    </Hint>
  );

  return (
    <>
      <section aria-busy={busy || undefined} aria-labelledby="connections-accounts-title" className="flex min-w-0 flex-col gap-3">
        <div className="flex min-h-5 items-center justify-between gap-2">
          <SectionLabel id="connections-accounts-title" level={3}>
            {t("accounts.title")}
          </SectionLabel>
          {refreshAction}
        </div>
        {accounts.length > 0 ? (
          <ItemGroup aria-label={t("accounts.title")} role="list">
            {accounts.map((account) => (
              <Row
                detail={account.providerName}
                icon={<AccountMark flavor={account.flavor} />}
                key={`${account.provider}:${account.accountId}`}
                label={
                  <>
                    <span className="truncate" title={account.label}>
                      {account.label}
                    </span>
                    {account.reconnect ? <Badge variant="attention">{t("accounts.needsAttention")}</Badge> : null}
                  </>
                }
                layout={account.reconnect ? "responsive-actions" : "default"}
                role="listitem"
                trailing={
                  <>
                    {account.reconnect ? (
                      <Button
                        disabled={busy}
                        size="compact"
                        variant="secondary"
                        onClick={(event) => reconnect(account, event.currentTarget)}
                      >
                        <RefreshCw aria-hidden="true" />
                        {t("accounts.reconnect")}
                      </Button>
                    ) : null}
                    <Hint label={t("accounts.disconnect")}>
                      <Button
                        aria-label={t("accounts.disconnectNamed", { name: account.label })}
                        disabled={busy}
                        size="icon-compact"
                        variant="ghost"
                        onClick={() => void disconnectAccount(account)}
                      >
                        <Unlink aria-hidden="true" strokeWidth={1.7} />
                      </Button>
                    </Hint>
                  </>
                }
              />
            ))}
          </ItemGroup>
        ) : (
          <ItemGroup>
            {/* An account whose calendars are still being fetched is not a
                missing account, and saying "none" while one is arriving is how
                someone concludes the connection failed and does it again. */}
            <Row
              detail={importing ? t("accounts.importingDetail") : importFailed ? undefined : t("accounts.addBelow")}
              icon={<Link2 />}
              label={importing ? t("accounts.importing") : importFailed ? t("accounts.importFailed") : t("accounts.none")}
              role={importing ? "status" : undefined}
            />
          </ItemGroup>
        )}
        {accessLeft ? (
          <ItemGroup>
            <Row
              label={t("accounts.accessLeft", { provider: accessLeft.name })}
              role="status"
              trailing={accessLeft.links.map((link) => (
                <Button asChild key={link.href} size="compact" variant="link">
                  <a href={link.href} rel="noopener noreferrer" target="_blank">
                    {t(`accounts.accessLink.${ACCESS_LINKS[link.href]}`)}
                  </a>
                </Button>
              ))}
            />
          </ItemGroup>
        ) : null}
        {unread.map((entry) => (
          <UnreadCalendars
            account={entry.account}
            busy={busy}
            key={entry.account.id}
            label={unreadLabel(entry.account.id)}
            retrying={retryingUnread === entry.account.id}
            // Only a failed read is worth repeating; what Musubi may not read
            // changes at the provider.
            onRetry={entry.failed ? () => void retryUnread(entry) : undefined}
          />
        ))}
        {importFailed && accounts.length === 0 ? (
          <InlineError>{t("accounts.importFailedDetail", { reason: importFailed })}</InlineError>
        ) : null}
        {error && errorArea === "accounts" ? <InlineError>{error}</InlineError> : null}
      </section>

      {connections.capabilities.data?.googleAvailability ? (
        <AvailabilitySection
          connectionBusy={busy || importing}
          key={userId}
          userId={userId}
          onReconnect={() => void connectSocial("google")}
          onRefresh={async () => {
            await refreshAll();
            onNotice(t("accounts.refreshed"));
          }}
        />
      ) : null}

      {federatedServers.length > 0 ? (
        <section aria-labelledby="connections-servers-title" className="flex min-w-0 flex-col gap-3">
          <SectionLabel id="connections-servers-title" level={3}>
            {t("servers.title")}
          </SectionLabel>
          <ItemGroup aria-label={t("servers.list")} role="list">
          {federatedServers.map((server) => {
            const status =
              server.state === "active" ? null : server.state === "unauthorized" ? t("servers.needsInvite") : t("servers.unreachable");
            return (
              <Row
                // The version because federation is the one clock nobody here
                // winds: that server updates when its owner decides to.
                detail={server.version ? t("servers.version", { version: server.version }) : t("servers.unknownVersion")}
                icon={<ProviderIcon flavor={null} />}
                key={server.connectionId}
                label={
                  <>
                    <span className="truncate">{server.label}</span>
                    {status ? <Badge variant="attention">{status}</Badge> : null}
                  </>
                }
                role="listitem"
                trailing={
                  <>
                    {server.state === "unreachable" ? (
                      <Button
                        aria-label={t("servers.retry", { name: server.label })}
                        disabled={busy}
                        size="compact"
                        variant="secondary"
                        onClick={() => void federated.refetch()}
                      >
                        <RefreshCw aria-hidden="true" />
                        {t("common.retry")}
                      </Button>
                    ) : null}
                    <Hint label={t("accounts.disconnect")}>
                      <Button
                        aria-label={t("accounts.disconnectNamed", { name: server.label })}
                        disabled={busy}
                        size="icon-compact"
                        variant="ghost"
                        onClick={() => {
                          setErrorArea("accounts");
                          void run(async () => {
                            await connections.disconnectFederatedServer(server.server);
                            onNotice(t("accounts.disconnected", { name: server.label }));
                          }, t("servers.disconnectFailed"));
                        }}
                      >
                        <Unlink aria-hidden="true" strokeWidth={1.7} />
                      </Button>
                    </Hint>
                  </>
                }
              />
            );
          })}
          </ItemGroup>
        </section>
      ) : null}

      <SettingsSection title={t("connect.title")} variant="plain">
        {connections.capabilities.isPending ? (
          <p aria-live="polite" className="text-13 text-muted-foreground">
            {t("connect.loading")}
          </p>
        ) : connections.capabilities.isError ? (
          <InlineError>{t("connect.loadFailed")}</InlineError>
        ) : providers.length > 0 ? (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {providers.includes("google") ? (
                <Button aria-label="Google Calendar" disabled={busy} variant="secondary" onClick={() => void connectSocial("google")}>
                  <ProviderGlyph provider="google" />
                  Google
                </Button>
              ) : null}
              {providers.includes("microsoft") ? (
                <Button disabled={busy} variant="secondary" onClick={() => void connectSocial("microsoft")}>
                  <ProviderGlyph provider="microsoft" />
                  Outlook
                </Button>
              ) : null}
              {providers.includes("caldav") ? (
                <>
                  <Button
                    aria-label="Apple / iCloud"
                    disabled={busy}
                    variant="secondary"
                    onClick={(event) =>
                      openCaldav({ apple: true, password: "", serverUrl: APPLE_CALDAV_URL, username: "" }, event.currentTarget)
                    }
                  >
                    <ProviderGlyph provider="apple" />
                    iCloud
                  </Button>
                  <Button
                    disabled={busy}
                    variant="secondary"
                    onClick={(event) =>
                      openCaldav({ apple: false, password: "", serverUrl: "", username: "" }, event.currentTarget)
                    }
                  >
                    <Globe aria-hidden="true" strokeWidth={1.7} />
                    CalDAV
                  </Button>
                </>
              ) : null}
            </div>
          </div>
        ) : (
          <p className="text-13 text-muted-foreground">{t("connect.none")}</p>
        )}
        {error && errorArea === "add" ? <InlineError>{error}</InlineError> : null}
      </SettingsSection>

      <SettingsSection title={t("invite.title")} variant="plain">
        {invite ? (
          <InvitePreview
            busy={busy}
            invite={invite}
            onCancel={() => {
              setInvite(undefined);
              setError("");
              focusInviteInput();
            }}
            onJoin={() => void acceptInvite()}
          />
        ) : (
          <form onSubmit={(event) => void previewInvite(event)}>
            <InputGroup>
              <InputGroupInput
                aria-label={t("invite.link")}
                disabled={busy}
                placeholder="https://server/invite/…"
                ref={inviteInputRef}
                value={inviteValue}
                onChange={(event) => setInviteValue(event.target.value)}
              />
              <InputGroupAddon align="inline-end">
                <Button disabled={!inviteValue.trim()} loading={busy} size="compact" type="submit">
                  {t("invite.open")}
                </Button>
              </InputGroupAddon>
            </InputGroup>
          </form>
        )}
        {error && errorArea === "invite" ? <InlineError>{error}</InlineError> : null}
      </SettingsSection>

      {caldav ? (
        <CaldavDialog
          initial={caldav.draft}
          returnFocus={caldav.trigger}
          onConnect={async (input) => {
            const { connectedAccount, notAllowed } = await connections.connectCaldav(input);
            setAccessLeft(undefined);
            // Only an answer that names the account says what was read; a
            // list of another account, or one kept while reading waits, stays.
            // Try again is offered only while a calendar failed; one Musubi may
            // not read is information, also in a failed connect.
            if (connectedAccount)
              setCaldavUnread(userId, connectedAccount.id, { account: connectedAccount, failed: caldavHasFailedCalendar(connectedAccount) });
            else {
              if (notAllowed) setCaldavUnread(userId, notAllowed.id, { account: notAllowed, failed: false });
              onNotice(t("connect.connected"));
            }
            return true;
          }}
          onOpenChange={(next) => {
            if (!next) setCaldav(undefined);
          }}
        />
      ) : null}
    </>
  );
}

function InvitePreview({
  busy,
  invite,
  onCancel,
  onJoin,
}: {
  busy: boolean;
  invite: { parsed: ParsedInvite; preview: InvitePreviewData };
  onCancel: () => void;
  onJoin: () => void;
}) {
  const t = useText(settings);
  const members = t("invite.members", { count: invite.preview.members.length });
  const events = t("invite.events", { count: invite.preview.events.length });
  const source = invite.parsed.server ? new URL(invite.parsed.server).host : t("calendars.thisServer");

  return (
    <div aria-label={t("invite.preview")} className="flex flex-col gap-3" role="region">
      <ItemGroup>
        <Row
          detail={t("invite.content", { events, members })}
          icon={<CalendarDot color={invite.preview.color} />}
          label={
            <>
              <span className="truncate">{invite.preview.name}</span>
              <Badge variant="muted">{t("invite.viewOnly")}</Badge>
            </>
          }
          value={source}
        />
      </ItemGroup>
      <div className="flex justify-end gap-2">
        <Button autoFocus disabled={busy} variant="secondary" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button loading={busy} onClick={onJoin}>
          {t("invite.join")}
        </Button>
      </div>
    </div>
  );
}
