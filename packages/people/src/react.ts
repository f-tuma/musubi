import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { blankForm, cardPatch, formOf, namedForm, newCard, writableCards, type PersonForm } from "./edit";
import { possiblePairs, type Pair } from "./join";
import { letterSections, peopleIn, personEntries, personEntry, type PeopleView, type PersonEntry } from "./list";
import { meetingsByEmail, seeingSoon } from "./meetings";
import type { PeopleState, Person } from "./model";
import type { NewMeeting, PeopleSource } from "./source";
import { wordsFor, type Reading, type Words } from "./words";

/** What the place of the card shows. */
export type CardMode = "card" | "edit" | "new";

/** Said once after a change, with the way back where there is one. */
export type PeopleNotice = { key: number; text: string; undo?: () => void };

export type PeopleSpaceOptions = Reading & {
  now: number;
  /** The language names are sorted by: the one of the device, not of the texts. */
  sortLanguage: string;
};

/**
 * The state of the space People, one for all its parts: which people are on
 * show, who is open, and what is being written. The screens only draw it.
 */
export function usePeopleSpace(source: PeopleSource, options: PeopleSpaceOptions) {
  const { language, timeZone, hour12, now, sortLanguage } = options;
  const state = useSyncExternalStore(source.subscribe, source.read, source.read);
  const words = useMemo(() => wordsFor({ language, timeZone, hour12 }), [language, timeZone, hour12]);

  const [view, setView] = useState<PeopleView>({ kind: "all" });
  const [openID, setOpenID] = useState<string | null>(null);
  const [mode, setMode] = useState<CardMode>("card");
  const [form, setForm] = useState<PersonForm | null>(null);
  const [started, setStarted] = useState<PersonForm | null>(null);
  const [bookIDs, setBookIDs] = useState<string[] | null>(null);
  const [leaving, setLeaving] = useState<(() => void) | null>(null);
  const [planID, setPlanID] = useState<string | null>(null);
  const [notice, setNotice] = useState<PeopleNotice | null>(null);
  const [later, setLater] = useState<ReadonlySet<string>>(new Set());
  const noticeKey = useRef(0);

  const all = useMemo(() => personEntries(state.people, sortLanguage), [state.people, sortLanguage]);
  const byEmail = useMemo(() => meetingsByEmail(state.meetings), [state.meetings]);
  const shown = useMemo(() => {
    if (view.kind === "all") return all;
    const ids = new Set(peopleIn(view, state).map(person => person.id));
    return all.filter(entry => ids.has(entry.id));
  }, [all, view, state]);
  const soonest = useMemo(() => seeingSoon(all, byEmail, now, timeZone), [all, byEmail, now, timeZone]);
  const soon = useMemo(() => {
    if (view.kind === "all") return soonest;
    return view.kind === "group" ? seeingSoon(shown, byEmail, now, timeZone, Infinity) : [];
  }, [byEmail, now, shown, soonest, timeZone, view.kind]);
  const sections = useMemo(() => {
    if (view.kind !== "group") return letterSections(shown);
    const first = new Set(soon.map(({ item }) => item.id)), entries = shown.filter(entry => !first.has(entry.id));
    return entries.length > 0 ? [{ letter: "", entries }] : [];
  }, [shown, soon, view.kind]);
  const pairs = useMemo(() => possiblePairs(state.people, state.keptApart), [state.people, state.keptApart]);

  const entryOf = useCallback(
    (id: string | null): PersonEntry | null => {
      const person = state.people.find(item => item.id === id);
      return person ? personEntry(person, sortLanguage) : null;
    },
    [state.people, sortLanguage],
  );
  const nameOf = (entry: PersonEntry | null) => entry?.name ?? words.t("noName");

  const writableBooks = state.books.filter(book => book.canWrite && !book.needsSignIn);
  const isDirty = mode !== "card" && JSON.stringify(form) !== JSON.stringify(started);

  function say(text: string, undo?: () => void) {
    setNotice({ key: (noticeKey.current += 1), text, ...(undo && { undo }) });
  }

  /** Runs `then` at once, or asks first when something written would be lost. */
  function leaveForm(then: () => void) {
    if (isDirty) setLeaving(() => then);
    else then();
  }

  function closeForm() {
    setMode("card");
    setForm(null);
    setStarted(null);
    setLeaving(null);
  }

  function startForm(next: Exclude<CardMode, "card">, value: PersonForm) {
    setForm(value);
    setStarted(value);
    setMode(next);
    setLeaving(null);
  }

  const pairQueue = [...pairs.filter(pair => !later.has(pair.id)), ...pairs.filter(pair => later.has(pair.id))];

  return {
    state,
    words,
    now,
    timeZone,
    sortLanguage,
    view,
    /** Everybody under letters. In a group only those not in `soon`, without a letter. */
    sections,
    /** Who I meet within a week: above the letters, or first in a group. */
    soon,
    /** The same over all people, for the search before anything is typed. */
    soonest,
    shown,
    all,
    byEmail,
    counts: {
      all: state.people.length,
      favourites: state.people.filter(person => person.favourite).length,
      group: (id: string) => peopleIn({ kind: "group", id }, state).length,
      book: (id: string) => peopleIn({ kind: "book", id }, state).length,
    },
    nameOf,
    entryOf,
    writableBooks,

    /** The page as named above the list. */
    heading: headingOf(view, state, words),
    /** Who is worth opening first where the card is always in sight. */
    first: soon[0]?.item ?? shown[0] ?? null,

    /** Who is open, or null. */
    open: entryOf(openID),
    mode,
    show(next: PeopleView) {
      leaveForm(() => {
        closeForm();
        setView(next);
        setOpenID(null);
        setLater(new Set());
      });
    },
    select(id: string | null) {
      if (id === openID && mode === "card") return;
      leaveForm(() => {
        closeForm();
        setOpenID(id);
      });
    },

    /** The form in the place of the card. */
    form,
    setForm,
    isDirty,
    bookIDs: bookIDs?.filter(id => writableBooks.some(book => book.id === id)) ?? writableBooks.slice(0, 1).map(book => book.id),
    setBookIDs,
    startNew(name = "") {
      if (writableBooks.length === 0) return;
      const value = blankForm();
      leaveForm(() => {
        startForm("new", value);
        if (name) setForm({ ...value, given: name });
      });
    },
    startEdit() {
      const person = state.people.find(item => item.id === openID);
      if (person && writableCards(person, state.books).length > 0) startForm("edit", formOf(person));
    },
    cancelForm: () => leaveForm(closeForm),
    save(value: PersonForm, toBooks: readonly string[]) {
      if (mode === "new") setOpenID(source.create(newCard(namedForm(value, value.given)), toBooks));
      const person = state.people.find(item => item.id === openID);
      if (mode === "edit" && person && started) {
        const patches = writableCards(person, state.books)
          .map(stored => ({ cardID: stored.id, patch: cardPatch(started, value, stored.card) }))
          .filter(({ patch }) => Object.keys(patch).length > 0);
        if (patches.length > 0) source.change(patches);
      }
      closeForm();
    },
    /** Set while the question about unsaved changes is open. */
    leaving: leaving && { discard: leaving, stay: () => setLeaving(null) },

    remove(id: string) {
      const entry = entryOf(id), undo = source.remove(id);
      closeForm();
      setOpenID(null);
      say(words.t("remove.done", { name: nameOf(entry) }), undo);
    },
    setFavourite: source.setFavourite,
    tryAgain: source.tryAgain,
    giveUp: source.giveUp,

    /** The pairs to decide about, those put off last. */
    pairs: pairQueue,
    pairsDecidedLater: later,
    join(pair: Pair, chosen: Person["chosen"]) {
      const [a, b] = pair.people, undo = source.join(a.id, b.id, chosen);
      const joined = source.read().people.find(person => person.id === a.id);
      say(words.t("twice.joined", { name: nameOf(joined ? personEntry(joined, sortLanguage) : null) }), undo);
    },
    keepApart(pair: Pair) {
      say(words.t("twice.keptApart"), source.keepApart(pair.people[0].id, pair.people[1].id));
    },
    decideLater: (pair: Pair) => setLater(before => new Set([...before].filter(id => id !== pair.id)).add(pair.id)),
    separate(id: string) {
      closeForm();
      source.separate(id);
      say(words.t("twice.undone"));
    },

    planned: entryOf(planID),
    startPlan: setPlanID,
    plan(meeting: NewMeeting, name: string) {
      source.plan(meeting);
      setPlanID(null);
      say(words.t("plan.done", { name }));
    },

    notice,
    dismissNotice: () => setNotice(null),
  };
}

function headingOf(view: PeopleView, state: PeopleState, { t }: Words): string {
  if (view.kind === "group") return state.groups.find(group => group.id === view.id)?.card.name?.trim() || t("noName");
  if (view.kind === "book") return state.books.find(book => book.id === view.id)?.name ?? "";
  return t(view.kind === "pairs" ? "twice.title" : view.kind);
}

export type PeopleSpace = ReturnType<typeof usePeopleSpace>;

const NOTICE_TIME = 9_000;

/** Takes the notice away after a while. The component that shows it calls this. */
export function useNoticeTimeout(notice: PeopleNotice | null, dismiss: () => void) {
  const latest = useRef(dismiss);
  latest.current = dismiss;
  const key = notice?.key;
  useEffect(() => {
    if (key === undefined) return;
    const timer = setTimeout(() => latest.current(), NOTICE_TIME);
    return () => clearTimeout(timer);
  }, [key]);
}

const MINUTE = 60_000;

/** The time now, renewed as each minute begins. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), MINUTE - (Date.now() % MINUTE));
    return () => clearTimeout(timer);
  }, [now]);
  return now;
}

/** True once `waiting` has lasted a second: a short wait is not worth a word. */
export function useLongWait(waiting: boolean): boolean {
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setLong(true), 1_000);
    return () => {
      clearTimeout(timer);
      setLong(false);
    };
  }, [waiting]);
  return waiting && long;
}
