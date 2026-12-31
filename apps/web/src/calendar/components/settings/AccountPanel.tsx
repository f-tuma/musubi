import { settings } from "@musubi/i18n/areas/settings";
import { useText } from "@musubi/i18n/react";
import { Camera, KeyRound, Mail, Pencil, Trash2 } from "lucide-react";
import { type FormEvent, type RefObject, useCallback, useId, useRef, useState } from "react";
import { deleteAccount, uploadAvatar } from "~/api/resources";
import { authClient } from "~/auth/auth-client";
import { Avatar } from "~/components/ui/avatar";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import {
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Field, FieldGroup } from "~/components/ui/field";
import { InlineError } from "~/components/ui/inline-error";
import { Input } from "~/components/ui/input";
import { RowAction } from "~/components/ui/row";
import { SettingsSection } from "~/components/ui/settings-section";
import { useAsyncAction } from "~/lib/use-async-action";

export type AccountPanelProps = {
  onNotice: (message: string) => void;
  /** The account is on its way out; the window has nothing left to show. */
  onClose: () => void;
};

type AccountUser = {
  email: string;
  // Decides who is asked to approve a change of address, so the copy can say
  // which inbox to look in rather than guessing.
  emailVerified?: boolean;
  image?: null | string;
  name: string;
};

const AVATAR_MAX_BYTES = 256 * 1024;
const AVATAR_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// Strip the `data:<mime>;base64,` prefix — the API wants raw base64.
function toBase64(file: File, unreadable: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(unreadable));
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.readAsDataURL(file);
  });
}

/** Who you are to the people you share with, and how to leave. */
export function AccountPanel({ onClose, onNotice }: AccountPanelProps) {
  const t = useText(settings);
  const session = authClient.useSession();
  const user = session.data?.user;
  const avatarInputRef = useRef<HTMLInputElement>(null);
  const avatarActionRef = useRef<HTMLButtonElement>(null);
  const setAvatarInput = useCallback((input: HTMLInputElement | null) => {
    avatarInputRef.current = input;
    if (!input) return;
    const restoreFocus = () => avatarActionRef.current?.focus();
    input.addEventListener("cancel", restoreFocus);
    return () => {
      input.removeEventListener("cancel", restoreFocus);
      avatarInputRef.current = null;
    };
  }, []);
  const nameActionRef = useRef<HTMLButtonElement>(null);
  const emailActionRef = useRef<HTMLButtonElement>(null);
  const deleteActionRef = useRef<HTMLButtonElement>(null);
  const [editor, setEditor] = useState<"name" | "email" | "delete">();
  const { busy, error, run, setError } = useAsyncAction();

  async function changeAvatar(file: File) {
    if (!AVATAR_TYPES.has(file.type)) {
      setError(t("profile.photo.type"));
      return;
    }
    if (file.size > AVATAR_MAX_BYTES) {
      setError(t("profile.photo.size"));
      return;
    }
    await run(async () => {
      const { url } = await uploadAvatar(await toBase64(file, t("profile.photo.unreadable")));
      const result = await authClient.updateUser({ image: url });
      if (result.error) throw new Error(result.error.message);
      await session.refetch();
      onNotice(t("profile.photo.updated"));
    }, t("profile.photo.failed"));
  }

  async function resetPassword() {
    if (!user?.email) return;
    await run(async () => {
      const result = await authClient.requestPasswordReset({
        email: user.email,
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (result.error) throw new Error(result.error.message);
      onNotice(t("security.resetSent"));
    }, t("security.resetFailed"));
  }

  function openEditor(next: "name" | "email" | "delete") {
    setError("");
    setEditor(next);
  }

  const closeEditor = (open: boolean) => {
    if (!open) setEditor(undefined);
  };

  return (
    <>
      <div aria-busy={busy || undefined} className="flex items-center gap-4">
        <input
          accept="image/png,image/jpeg,image/webp"
          aria-label={t("profile.photo.choose")}
          className="sr-only"
          disabled={busy}
          ref={setAvatarInput}
          tabIndex={-1}
          type="file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void changeAvatar(file);
          }}
        />
        <button
          aria-label={t("profile.photo.change")}
          className="group/avatar relative flex-none cursor-pointer rounded-full disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!user || busy}
          ref={avatarActionRef}
          title={t("profile.photo.change")}
          type="button"
          onClick={() => avatarInputRef.current?.click()}
        >
          <Avatar image={user?.image} name={user?.name ?? "Musubi"} size="profile" />
          <span
            aria-hidden="true"
            className="absolute -right-1 -bottom-1 grid size-7 place-content-center rounded-full border border-border bg-panel text-muted-foreground transition-colors duration-fast group-hover/avatar:text-foreground"
          >
            <Camera className="size-3.5" strokeWidth={1.7} />
          </span>
        </button>
        <div className="grid min-w-0 gap-0.5">
          <span className="truncate font-display font-bold text-20 text-foreground">{user?.name ?? t("profile.unnamed")}</span>
          <span className="truncate text-13 text-muted-foreground">{user?.email ?? t("profile.loading")}</span>
        </div>
      </div>

      {error ? <InlineError>{error}</InlineError> : null}

      <SettingsSection title={t("profile.title")} help={t("profile.help")}>
        <RowAction
          detail={user?.name}
          disabled={!user || busy}
          icon={<Pencil />}
          label={t("profile.name")}
          ref={nameActionRef}
          onClick={() => openEditor("name")}
        />
        <RowAction
          detail={user?.email}
          disabled={!user || busy}
          icon={<Mail />}
          label={t("profile.email")}
          ref={emailActionRef}
          onClick={() => openEditor("email")}
        />
      </SettingsSection>

      <SettingsSection title={t("security.title")}>
        <RowAction
          detail={t("security.resetDetail")}
          disabled={!user?.email || busy}
          icon={<KeyRound />}
          label={t("security.reset")}
          showChevron={false}
          onClick={() => void resetPassword()}
        />
        <RowAction
          detail={t("deleteAccount.detail")}
          disabled={!user || busy}
          icon={<Trash2 />}
          label={t("deleteAccount.action")}
          ref={deleteActionRef}
          tone="destructive"
          onClick={() => openEditor("delete")}
        />
      </SettingsSection>

      {user && editor === "name" ? (
        <EditNameDialog
          key={user.name}
          onNotice={onNotice}
          onOpenChange={closeEditor}
          onRefetch={() => session.refetch()}
          returnFocus={nameActionRef}
          user={user}
        />
      ) : null}

      {user && editor === "email" ? (
        <EditEmailDialog
          key={user.email}
          onNotice={onNotice}
          onOpenChange={closeEditor}
          returnFocus={emailActionRef}
          user={user}
        />
      ) : null}

      {user && editor === "delete" ? (
        <DeleteAccountDialog
          onDeleted={() => {
            setEditor(undefined);
            onNotice(t("deleteAccount.sent"));
            onClose();
          }}
          onOpenChange={closeEditor}
          returnFocus={deleteActionRef}
          userName={user.name}
        />
      ) : null}
    </>
  );
}

function EditNameDialog({
  onNotice,
  onOpenChange,
  onRefetch,
  returnFocus,
  user,
}: {
  onNotice: (message: string) => void;
  onOpenChange: (open: boolean) => void;
  onRefetch: () => Promise<unknown>;
  returnFocus: RefObject<HTMLElement | null>;
  user: AccountUser;
}) {
  const t = useText(settings);
  const formId = useId();
  const [name, setName] = useState(user.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const { busy, error, run } = useAsyncAction();
  const trimmedName = name.trim();
  const canSave = trimmedName.length > 0 && trimmedName !== user.name;

  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    const saved = await run(async () => {
      const result = await authClient.updateUser({ name: trimmedName });
      if (result.error) throw new Error(result.error.message);
      await onRefetch();
      return true;
    }, t("editName.failed"));
    if (saved) {
      onNotice(t("editName.updated"));
      onOpenChange(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        closeLabel={t("editName.close")}
        initialFocus={inputRef}
        returnFocus={returnFocus}
        size="compact"
      >
        <DialogHeader>
          <DialogTitle>{t("profile.name")}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <form id={formId} onSubmit={(event) => void saveName(event)}>
            <FieldGroup>
              <Field help={t("editName.help")} label={t("profile.name")}>
                <Input
                  autoComplete="name"
                  disabled={busy}
                  maxLength={80}
                  ref={inputRef}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                />
              </Field>
              {error ? <InlineError>{error}</InlineError> : null}
            </FieldGroup>
          </form>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button disabled={busy} variant="secondary">
              {t("common.cancel")}
            </Button>
          </DialogClose>
          <Button disabled={!canSave} form={formId} loading={busy} type="submit">
            {t("common.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteAccountDialog({
  onDeleted,
  onOpenChange,
  returnFocus,
  userName,
}: {
  onDeleted: () => void;
  onOpenChange: (open: boolean) => void;
  returnFocus: RefObject<HTMLElement | null>;
  userName: string;
}) {
  const t = useText(settings);
  const formId = useId();
  const [confirmation, setConfirmation] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const { busy, error, run } = useAsyncAction();
  const matches = confirmation === userName;

  async function removeAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!matches) return;
    const deleted = await run(async () => {
      await deleteAccount();
      return true;
    }, t("deleteAccount.failed"));
    if (deleted) onDeleted();
  }

  return (
    <ConfirmationDialog
      closeLabel={t("deleteAccount.close")}
      confirmDisabled={!matches}
      confirmForm={formId}
      confirmLabel={t("deleteAccount.action")}
      description={t("deleteAccount.description")}
      initialFocus={inputRef}
      loading={busy}
      open
      returnFocus={returnFocus}
      title={t("deleteAccount.title")}
      onOpenChange={onOpenChange}
    >
      <form id={formId} onSubmit={(event) => void removeAccount(event)}>
        <FieldGroup>
          <Field label={t("deleteAccount.confirm", { name: userName })}>
            <Input
              autoComplete="off"
              disabled={busy}
              placeholder={userName}
              ref={inputRef}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </Field>
          {error ? <InlineError>{error}</InlineError> : null}
        </FieldGroup>
      </form>
    </ConfirmationDialog>
  );
}

function EditEmailDialog({
  onNotice,
  onOpenChange,
  returnFocus,
  user,
}: {
  onNotice: (message: string) => void;
  onOpenChange: (open: boolean) => void;
  returnFocus: RefObject<HTMLElement | null>;
  user: AccountUser;
}) {
  const t = useText(settings);
  const formId = useId();
  const [email, setEmail] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const { busy, error, run } = useAsyncAction();
  const next = email.trim().toLowerCase();
  const canSave = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(next) && next !== user.email.toLowerCase();

  async function saveEmail(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    const sent = await run(async () => {
      const result = await authClient.changeEmail({ callbackURL: "/", newEmail: next });
      if (result.error) throw new Error(result.error.message);
      return true;
    }, t("editEmail.failed"));

    if (sent) {
      // Deliberately the same sentence whether or not the address is already
      // taken: the server answers identically for that reason, and saying more
      // here would turn this form into a way to test who has an account.
      onNotice(
        user.emailVerified
          ? t("editEmail.checkCurrent", { email: user.email })
          : t("editEmail.checkNew", { email: next }),
      );
      onOpenChange(false);
    }
  }

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t("editEmail.close")} initialFocus={inputRef} returnFocus={returnFocus} size="compact">
        <DialogHeader>
          <DialogTitle>{t("editEmail.title")}</DialogTitle>
          <DialogDescription>
            {user.emailVerified ? t("editEmail.approvedByCurrent") : t("editEmail.confirmedByNew")}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <form id={formId} onSubmit={(event) => void saveEmail(event)}>
            <FieldGroup>
              <Field description={t("editEmail.current", { email: user.email })} label={t("editEmail.new")}>
                <Input
                  autoComplete="email"
                  disabled={busy}
                  inputMode="email"
                  placeholder="you@example.com"
                  ref={inputRef}
                  type="email"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                />
              </Field>
              {error ? <InlineError>{error}</InlineError> : null}
            </FieldGroup>
          </form>
        </DialogBody>
        <DialogFooter>
          <DialogClose asChild>
            <Button disabled={busy} variant="secondary">
              {t("common.cancel")}
            </Button>
          </DialogClose>
          <Button disabled={!canSave} form={formId} loading={busy} type="submit">
            {t("editEmail.send")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
