import { booksOf, formProblems, isWorthSaving, writableCards, type PersonEntry, type PersonForm as Form, type ReachEntry, type ReachKind, type ReachType } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { Plus, Trash2, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { ConfirmationDialog } from "~/components/ui/confirmation-dialog";
import { Field, FieldLegend, FieldSet } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { ItemPanel } from "~/components/ui/item";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "~/components/ui/menu";
import { Segmented } from "~/components/ui/segmented";
import { Select } from "~/components/ui/select";
import { Textarea } from "~/components/ui/textarea";
import { PersonFace } from "./PersonFace";

const KINDS = { phone: ["mobile", "home", "work", "other"], email: ["home", "work", "other"], address: ["home", "work", "other"] } as const;
const INPUT = {
  phone: { autoComplete: "off", inputMode: "tel", type: "tel" },
  email: { autoComplete: "off", inputMode: "email", type: "text" },
  address: { autoComplete: "off", type: "text" },
} as const;
const REMOVE = { phone: "form.removePhone", email: "form.removeEmail", address: "form.removeAddress" } as const;
const REACH_TYPES = ["phone", "email", "address"] as const;
/** What a new person can have besides a name, a number and an address. */
const EXTRAS = { work: "form.company", address: "form.address", birthday: "form.birthday", note: "form.note" } as const;
type Extra = keyof typeof EXTRAS;

type PartProps = { form: Form; problems: ReturnType<typeof formProblems>; setForm: (form: Form) => void; space: PeopleSpace };

function KindSelect({ entry, onChange, space }: { entry: ReachEntry; onChange: (kind: ReachKind) => void; space: PeopleSpace }) {
  const { kind, t } = space.words;
  const own = typeof entry.kind === "object" ? entry.kind : null;
  const known = KINDS[entry.type].map(value => ({ label: kind(value), value: value as string }));
  // A word of the person's own is kept, and offered as long as it is chosen.
  const options = own ? [{ label: own.text, value: "" }, ...known] : known;
  return (
    <Select
      className="w-32 flex-none"
      label={t("kind.label")}
      options={options}
      value={own ? "" : (entry.kind as string)}
      onChange={value => { if (value) onChange(value as Exclude<ReachKind, object>); }}
    />
  );
}

/** Every number, address and place, each with its kind. */
function ReachFields({ form, problems, setForm, space }: PartProps) {
  const { t } = space.words;
  const added = useRef(0);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const change = (key: string, next: Partial<ReachEntry>) => setForm({ ...form, reach: form.reach.map(entry => (entry.key === key ? { ...entry, ...next } : entry)) });
  function add(type: ReachType) {
    const key = `${type}-added-${(added.current += 1)}`;
    setForm({ ...form, reach: [...form.reach, { key, type, kind: type === "phone" ? "mobile" : "home", text: "" }] });
    setFocusKey(key);
  }
  return (
    <FieldSet>
      <FieldLegend>{t("form.reach")}</FieldLegend>
      <div className="grid gap-1.5">
        {form.reach.map(entry => (
          <div className="flex items-start gap-1.5" key={entry.key}>
            <KindSelect entry={entry} space={space} onChange={kind => change(entry.key, { kind })} />
            <Field className="flex-1" error={problems.has(entry.key) ? t("form.badEmail") : undefined} label={t(`form.${entry.type}`)} labelHidden>
              <Input {...INPUT[entry.type]} autoFocus={entry.key === focusKey} placeholder={t(`form.${entry.type}`)} value={entry.text} onChange={event => change(entry.key, { text: event.target.value })} />
            </Field>
            <Button
              aria-label={t(REMOVE[entry.type], { value: entry.text })}
              size="icon"
              variant="ghost"
              onClick={() => setForm({ ...form, reach: form.reach.filter(item => item.key !== entry.key) })}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        ))}
      </div>
      <Menu>
        <MenuTrigger asChild>
          <Button className="self-start" size="compact" variant="ghost"><Plus aria-hidden="true" />{t("form.add")}</Button>
        </MenuTrigger>
        <MenuContent label={t("form.add")} onCloseAutoFocus={event => { if (focusKey) event.preventDefault(); }}>
          {REACH_TYPES.map(type => <MenuItem key={type} onSelect={() => add(type)}>{t(`form.${type}`)}</MenuItem>)}
        </MenuContent>
      </Menu>
    </FieldSet>
  );
}

function BirthdayFields({ form, problems, setForm, space }: PartProps) {
  const { monthName, t } = space.words;
  const errorID = useId(), date = form.birthday, isWrong = problems.has("birthday");
  const wrong = { "aria-describedby": isWrong ? errorID : undefined, "aria-invalid": isWrong || undefined };
  const change = (next: NonNullable<Form["birthday"]>) => {
    const birthday = { ...date, ...next };
    const kept = Object.fromEntries(Object.entries(birthday).filter(([, value]) => value));
    setForm({ ...form, birthday: Object.keys(kept).length > 0 ? kept : null });
  };
  const number = (text: string) => Number(text.replace(/\D/g, "").slice(0, 4)) || undefined;
  return (
    <FieldSet>
      <FieldLegend>{t("form.birthday")}</FieldLegend>
      <div className="flex gap-2">
        <Input {...wrong} aria-label={t("form.day")} className="w-16 flex-none" inputMode="numeric" placeholder={t("form.day")} value={date?.day ?? ""} onChange={event => change({ day: number(event.target.value) })} />
        <Select
          {...wrong}
          className="min-w-0 flex-1"
          label={t("form.month")}
          options={Array.from({ length: 12 }, (_, index) => ({ label: monthName(index + 1), value: `${index + 1}` }))}
          placeholder={t("form.month")}
          value={`${date?.month ?? ""}`}
          onChange={value => change({ month: Number(value) })}
        />
        <Input {...wrong} aria-label={t("form.year")} className="w-20 flex-none" inputMode="numeric" placeholder={t("form.year")} value={date?.year ?? ""} onChange={event => change({ year: number(event.target.value) })} />
        {date ? <Button aria-label={t("form.clear")} size="icon" title={t("form.clear")} variant="ghost" onClick={() => setForm({ ...form, birthday: null })}><X aria-hidden="true" /></Button> : null}
      </div>
      {isWrong ? <p className="text-13 text-destructive" id={errorID} role="alert">{t("form.badDate")}</p> : null}
    </FieldSet>
  );
}

/** Where a new person is saved. With one place there is nothing to ask. */
function SaveTo({ space }: { space: PeopleSpace }) {
  const { bookIDs, setBookIDs, writableBooks, words: { t } } = space;
  if (writableBooks.length < 2) return null;
  const both = "all";
  if (writableBooks.length > 3) {
    return (
      <Field label={t("form.saveTo")}>
        <Select label={t("form.saveTo")} options={writableBooks.map(book => ({ label: book.name, value: book.id }))} value={bookIDs[0] ?? ""} onChange={id => setBookIDs([id])} />
      </Field>
    );
  }
  return (
    <FieldSet>
      <FieldLegend>{t("form.saveTo")}</FieldLegend>
      <Segmented
        label={t("form.saveTo")}
        options={[...writableBooks.map(book => ({ label: book.name, value: book.id })), ...(writableBooks.length === 2 ? [{ label: t("form.saveToAll"), value: both }] : [])]}
        size="control"
        value={bookIDs.length > 1 ? both : bookIDs[0] ?? ""}
        onChange={id => setBookIDs(id === both ? writableBooks.map(book => book.id) : [id])}
      />
    </FieldSet>
  );
}

function DeletePerson({ entry, space }: { entry: PersonEntry; space: PeopleSpace }) {
  const { nameOf, remove, state, words: { format, t } } = space;
  const [asks, setAsks] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const cards = writableCards(entry.person, state.books);
  const books = state.books.filter(book => cards.some(stored => stored.bookID === book.id)).map(book => book.name);
  return (
    <>
      {/* From one place it goes at once and can be taken back. More places are worth a question. */}
      <Button aria-label={t("form.delete")} ref={trigger} size="icon" title={t("form.delete")} variant="secondary" onClick={() => (books.length > 1 ? setAsks(true) : remove(entry.id))}>
        <Trash2 aria-hidden="true" />
      </Button>
      <ConfirmationDialog
        cancelLabel={t("common.cancel")}
        closeLabel={t("plan.close")}
        confirmLabel={t("remove.confirm")}
        description={t("remove.text", { books: format.list(books) })}
        open={asks}
        returnFocus={trigger}
        title={t("remove.title", { name: nameOf(entry) })}
        onConfirm={() => { setAsks(false); remove(entry.id); }}
        onOpenChange={setAsks}
      />
    </>
  );
}

/** A person being written, in the place of the card. `entry` is null for a new one. */
export function PersonForm({ entry, space }: { entry: PersonEntry | null; space: PeopleSpace }) {
  const { bookIDs, cancelForm, form, nameOf, save, setForm, state, words: { format, t } } = space;
  const [showsProblems, setShowsProblems] = useState(false);
  const [extras, setExtras] = useState<readonly Extra[]>([]);
  if (!form) return null;
  const isNew = entry === null, found = formProblems(form), problems = showsProblems ? found : new Map<string, never>();
  const set = (next: Partial<Form>) => setForm({ ...form, ...next });
  const part = { form, problems, setForm, space };
  const has = (extra: Extra) => !isNew || extras.includes(extra);

  const books = entry ? booksOf(entry.person, state.books) : state.books.filter(book => bookIDs.includes(book.id));
  const readOnly = books.filter(book => !book.canWrite).map(book => book.name);
  const savesTo = format.list(books.filter(book => book.canWrite).map(book => book.name));

  function addExtra(extra: Extra) {
    setExtras([...extras, extra]);
    if (extra === "address") set({ reach: [...form!.reach, { key: "address-new", type: "address", kind: "home", text: "" }] });
  }

  return (
    <ItemPanel aria-label={isNew ? t("form.new") : t("form.edit", { name: nameOf(entry) })}>
      <form
        autoComplete="off"
        className="flex min-h-0 flex-1 flex-col gap-5"
        noValidate
        onSubmit={event => {
          event.preventDefault();
          if (found.size > 0) setShowsProblems(true);
          else if (isWorthSaving(form)) save(form, bookIDs);
        }}
      >
        {isNew ? <h2 className="font-display text-24 leading-tight font-bold text-foreground">{t("form.new")}</h2> : <PersonFace entry={entry} size="card" />}
        {isNew ? (
          <>
            <Field label={t("form.name")}><Input autoFocus value={form.given} onChange={event => set({ given: event.target.value })} /></Field>
            {has("work") ? <Field label={t("form.work")}><Input autoFocus value={form.work} onChange={event => set({ work: event.target.value })} /></Field> : null}
            {form.reach.map(line => (
              <Field error={problems.has(line.key) ? t("form.badEmail") : undefined} key={line.key} label={t(`form.${line.type}`)}>
                <Input
                  {...INPUT[line.type]}
                  autoFocus={line.type === "address"}
                  value={line.text}
                  onChange={event => set({ reach: form.reach.map(other => (other === line ? { ...line, text: event.target.value } : other)) })}
                />
              </Field>
            ))}
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t("form.given")}><Input autoFocus value={form.given} onChange={event => set({ given: event.target.value })} /></Field>
              <Field label={t("form.surname")}><Input value={form.surname} onChange={event => set({ surname: event.target.value })} /></Field>
            </div>
            <Field label={t("form.work")}><Input value={form.work} onChange={event => set({ work: event.target.value })} /></Field>
            <ReachFields {...part} />
          </>
        )}
        {has("birthday") ? <BirthdayFields {...part} /> : null}
        {has("note") ? <Field label={t("form.note")}><Textarea autoFocus={isNew} value={form.note} onChange={event => set({ note: event.target.value })} /></Field> : null}
        {isNew && extras.length < Object.keys(EXTRAS).length ? (
          <div className="flex flex-wrap gap-2">
            {(Object.keys(EXTRAS) as Extra[]).filter(extra => !extras.includes(extra)).map(extra => (
              <Button key={extra} size="compact" variant="secondary" onClick={() => addExtra(extra)}>{t(EXTRAS[extra])}</Button>
            ))}
          </div>
        ) : null}
        {isNew ? <SaveTo space={space} /> : null}
        <footer className="mt-auto grid gap-3">
          <p className="text-13 leading-normal wrap-anywhere text-muted-foreground">
            {readOnly.length > 0 ? t("form.savesToOnly", { books: savesTo, others: format.list(readOnly) }) : t("form.savesTo", { books: savesTo })}
          </p>
          <div className="flex items-center gap-2">
            <Button className="flex-1" disabled={!isWorthSaving(form)} type="submit">{t("form.save")}</Button>
            <Button variant="secondary" onClick={cancelForm}>{t("common.cancel")}</Button>
            {entry ? <DeletePerson entry={entry} space={space} /> : null}
          </div>
        </footer>
      </form>
    </ItemPanel>
  );
}
