import type { ContactCard, Phone } from "./contact";
import type { AddressBook, CardField, Group, Guest, Meeting, PeopleState, Person, PlanCalendar, StoredCard } from "./model";

export { memorySource } from "./memory";

/** Made-up people for stories and tests. None of them exists. */
export const DEMO_TIME_ZONE = "Europe/Prague";
/** A Wednesday, 11:24 in Prague. */
export const DEMO_NOW = Date.UTC(2027, 0, 6, 10, 24);

const ICLOUD = "icloud", GOOGLE = "google";

const books: AddressBook[] = [
  { id: ICLOUD, name: "iCloud", canWrite: true },
  { id: GOOGLE, name: "Google", canWrite: true },
];

const mobile = (number: string): Phone => ({ number, features: ["cell"] });

function card(uid: string, given: string, surname: string, more: Partial<ContactCard> = {}): ContactCard {
  const components = [
    ...(given ? [{ kind: "given" as const, value: given }] : []),
    ...(surname ? [{ kind: "surname" as const, value: surname }] : []),
  ];
  return { uid, kind: "individual", name: { components, full: [given, surname].filter(Boolean).join(" ") }, ...more };
}

const stored = (bookID: string, value: ContactCard): StoredCard => ({ id: `${bookID}-${value.uid}`, bookID, card: value });

const person = (first: StoredCard, ...others: StoredCard[]): Person => ({ id: first.id, cards: [first, ...others] });

const studio = [{ name: "Studio Pravda" }];

const people: Person[] = [
  {
    ...person(
      stored(ICLOUD, card("jana", "Jana", "Nová", {
        phones: [mobile("+420 601 000 123")],
        addresses: [{ street: "Francouzská 24", locality: "Praha 2", contexts: ["private"] }],
        anniversaries: [{ kind: "birth", date: { month: 3, day: 8 } }],
      })),
      stored(GOOGLE, card("jana", "Jana", "Nová", {
        organizations: studio, titles: ["produkční"],
        phones: [mobile("+420601000123")],
        emails: [{ address: "jana@example.cz", contexts: ["work"] }],
      })),
    ),
    favourite: true,
  },
  person(stored(ICLOUD, card("klara", "Klára", "Malá", {
    organizations: [{ name: "Poliklinika Vinohrady" }], phones: [mobile("+420 602 000 210")], emails: [{ address: "klara@example.cz" }],
  }))),
  person(stored(GOOGLE, card("petr", "Petr", "Horák", {
    organizations: studio, phones: [mobile("+420 602 000 318")], emails: [{ address: "petr@example.cz", contexts: ["work"] }],
  }))),
  { ...person(stored(ICLOUD, card("eva", "Eva", "Dostálová", { phones: [mobile("+420 602 000 415")] }))), favourite: true },
  person(stored(ICLOUD, card("tomas", "Tomáš", "Dvořák", {
    phones: [mobile("+420 602 000 456")], emails: [{ address: "tomas@example.cz" }],
    anniversaries: [{ kind: "birth", date: { month: 5, day: 12 } }],
  }))),
  person(stored(GOOGLE, card("tdvorak", "T.", "Dvořák", {
    organizations: studio, phones: [mobile("602 000 456")], emails: [{ address: "dvorak@example.com", contexts: ["work"] }],
  }))),
  person(stored(ICLOUD, card("lucie", "Lucie", "Hrubá", { phones: [mobile("+420 603 000 789")] }))),
  person(stored(ICLOUD, card("ondrej", "Ondřej", "Marek", { emails: [{ address: "ondrej@example.cz" }] }))),
  person(stored(GOOGLE, card("cermak", "Jan", "Čermák", { organizations: studio, emails: [{ address: "cermak@example.cz", contexts: ["work"] }] }))),
  person(stored(GOOGLE, card("chalupa", "Marie", "Chalupová", { organizations: studio, emails: [{ address: "chalupova@example.cz", contexts: ["work"] }] }))),
  person(stored(ICLOUD, card("dostalova", "Jana", "Dostálová", { phones: [mobile("+420 604 000 550")] }))),
  person(stored(ICLOUD, card("reha", "Karel", "Řeha", { phones: [mobile("+420 604 000 660")] }))),
  person(stored(ICLOUD, card("simek", "Adam", "Šimek", { emails: [{ address: "simek@example.cz" }] }))),
  person(stored(GOOGLE, card("simek", "Adam", "Šimek", { organizations: [{ name: "Tiskárna Karlín" }], emails: [{ address: "Simek@example.cz", contexts: ["work"] }] }))),
  person(stored(GOOGLE, card("zemanova", "Hana", "Zemanová", { organizations: studio, phones: [{ number: "+420 222 000 100", contexts: ["work"] }] }))),
  person(stored(ICLOUD, card("mama", "Máma", "", { phones: [mobile("+420 605 000 111")], emails: [{ address: "mama@example.cz" }] }))),
  person(stored(ICLOUD, card("tata", "Táta", "", { phones: [mobile("+420 605 000 112")] }))),
  person(stored(ICLOUD, card("ema", "Ema", "", { emails: [{ address: "ema@example.cz" }] }))),
];

const groups: Group[] = [
  { id: "family", bookID: ICLOUD, card: { uid: "family", name: "Rodina", members: ["JANA", "ema", "tata", "mama"] } },
  { id: "colleagues", bookID: GOOGLE, card: { uid: "colleagues", name: "Kolegové", members: ["jana", "petr", "tdvorak", "cermak", "chalupa", "zemanova"] } },
  { id: "school", bookID: ICLOUD, card: { uid: "school", name: "Škola a kroužky", members: ["klara", "simek"] } },
];

const calendars: PlanCalendar[] = [
  { id: "own", name: "Osobní", account: "iCloud", color: "#f89078", shape: "circle", canWrite: true, sendsInvitations: false, takesMyTime: true },
  { id: "family", name: "Rodina", account: "iCloud", color: "#f9cc41", shape: "flower", canWrite: true, sendsInvitations: false, takesMyTime: true },
  { id: "work", name: "Práce", account: "Google", color: "#84b6f9", shape: "square", canWrite: true, sendsInvitations: true, takesMyTime: true },
];

/** A time in Prague in the winter of the demo. */
const at = (day: number, hour: number, minute = 0) => new Date(Date.UTC(2027, 0, day, hour - 1, minute));
const comes = (email: string): Guest => ({ email, answer: "accepted" });

function meeting(id: string, title: string, start: Date, minutes: number, calendarIDs: [string, ...string[]], guests: Guest[] = []): Meeting {
  return {
    id, title, start, end: new Date(start.getTime() + minutes * 60_000),
    isAllDay: false, isCanceled: false, calendars: calendarIDs, originCalendarID: calendarIDs[0], guests,
  };
}

const meetings: Meeting[] = [
  meeting("lunch", "Oběd s Janou", at(6, 12, 30), 60, ["own", "family"], [comes("jana@example.cz")]),
  meeting("physio", "Fyzioterapie", at(6, 15), 60, ["own"], [comes("klara@example.cz")]),
  meeting("dentist", "Zubař", at(7, 8), 170, ["own"]),
  meeting("call", "Schůzka", at(7, 14), 60, ["work"], [comes("petr@example.cz")]),
  meeting("review", "Kontrola tisku", at(8, 8), 120, ["work"]),
  meeting("trip", "Výlet", at(9, 8), 340, ["family"], [comes("ema@example.cz")]),
  {
    ...meeting("away", "Jana na služební cestě", new Date(Date.UTC(2027, 0, 7)), 24 * 60, ["family"]),
    end: new Date(Date.UTC(2027, 0, 8)), isAllDay: true,
  },
  meeting("talk", "Prezentace", at(14, 10), 90, ["work"], [comes("jana@example.cz"), { email: "petr@example.cz", answer: "maybe" }]),
  meeting("cinema", "Kino", new Date(Date.UTC(2026, 11, 18, 18)), 120, ["own"], [comes("jana@example.cz")]),
  meeting("concert", "Koncert", new Date(Date.UTC(2026, 10, 27, 18)), 120, ["own"], [comes("jana@example.cz")]),
  meeting("start", "Začátek projektu", new Date(Date.UTC(2026, 9, 5, 8)), 60, ["work"], [comes("jana@example.cz"), comes("petr@example.cz")]),
];

export const demoState: PeopleState = {
  isLoaded: true,
  books,
  people,
  groups,
  keptApart: [],
  calendars,
  meetings,
  meetingsKnown: [{ start: Date.UTC(2026, 6, 1), end: Date.UTC(2027, 6, 1) }],
};

/** Nothing connected yet: only what a new account has. */
export const emptyState: PeopleState = { ...demoState, books: [], people: [], groups: [], calendars: [], meetings: [] };

/** An account that may only be read, and one that has to sign in again. */
export const readOnlyState: PeopleState = {
  ...demoState,
  books: [{ id: ICLOUD, name: "iCloud", canWrite: false }, { id: GOOGLE, name: "Google", canWrite: false, needsSignIn: true }],
};

/** Google did not take the last change of the first person. */
export const refusedState: PeopleState = {
  ...demoState,
  people: demoState.people.map((item, index) => {
    const [first, ...others] = item.cards;
    return index === 0 ? { ...item, cards: [first, ...others.map(other => ({ ...other, refused: ["birthday"] satisfies CardField[] }))] } : item;
  }),
};

/** Cards that are hard to show. */
export const hardPeople: Person[] = [
  person(stored(ICLOUD, card("long", "Maxmiliána Bernadeta Hedvika", "Schwarzenbergová-Kratochvílová z Nového Města nad Metují", {
    organizations: [{ name: "Nadace pro obnovu a dokumentaci drobných památek severovýchodních Čech, z. s." }],
    titles: ["vedoucí oddělení dokumentace, digitalizace a péče o sbírky"],
    phones: [mobile("+420 777 000 001")],
    emails: [{ address: "maxmiliana.bernadeta.hedvika.schwarzenbergova-kratochvilova@dokumentace.example.org", contexts: ["work"] }],
    addresses: [{ street: "Náměstí Československých parašutistů 1234/56\nzadní trakt, 3. patro", postcode: "549 01", locality: "Nové Město nad Metují", country: "Česká republika" }],
  }))),
  person(stored(GOOGLE, card("ten", "Deset", "Čísel", {
    phones: Array.from({ length: 10 }, (_, index) => ({
      number: `+420 700 000 0${10 + index}`,
      ...(index % 3 === 0 ? { features: ["cell"] } : index % 3 === 1 ? { contexts: ["work"] } : { label: `chata, linka ${index}` }),
    })),
  }))),
  person(stored(ICLOUD, { uid: "number", kind: "individual", phones: [mobile("+420 777 000 099")] })),
  person(stored(GOOGLE, { uid: "address", kind: "individual", emails: [{ address: "nobody@example.com" }] })),
  person(stored(ICLOUD, { uid: "blank", kind: "individual", notes: ["A card with only a note."] })),
  person(stored(GOOGLE, { uid: "org", kind: "org", organizations: [{ name: "Čistírna Žižkov" }], phones: [{ number: "222 000 200" }] })),
  person(stored(ICLOUD, card("one", "Ó", ""))),
  person(stored(GOOGLE, { uid: "han", kind: "individual", name: { components: [{ kind: "surname", value: "山田" }, { kind: "given", value: "太郎" }], full: "山田太郎" }, organizations: [{ name: "株式会社サンプル" }] })),
  person(stored(GOOGLE, card("cyrillic", "Олена", "Шевченко", { emails: [{ address: "olena@example.com" }] }))),
  person(stored(GOOGLE, card("greek", "Ελένη", "Παπαδοπούλου"))),
  person(stored(GOOGLE, { uid: "arabic", kind: "individual", name: { full: "ليلى حداد" }, phones: [mobile("+961 3 000 000")] })),
  person(stored(ICLOUD, card("emoji", "🎸 Honza", "Kapela"))),
];

export const hardState: PeopleState = {
  ...demoState,
  people: [...people, ...hardPeople],
  groups: [{ id: "hard", bookID: GOOGLE, card: { uid: "hard", name: "Všichni z dokumentace drobných památek a přátelé", members: ["ten", "address", "han", "cyrillic"] } }, ...groups],
  books: [
    { id: ICLOUD, name: "iCloud", canWrite: true },
    { id: GOOGLE, name: "maxmiliana.bernadeta@dokumentace.example.org", canWrite: true, needsSignIn: true },
  ],
};

const GIVEN = ["Adam", "Alžběta", "Božena", "Cyril", "Čeněk", "David", "Eliška", "František", "Hana", "Chrudoš", "Ivana", "Jan", "Karolína", "Lukáš", "Markéta", "Nikola", "Oldřich", "Pavla", "Řehoř", "Šárka", "Tomáš", "Věra", "Zdeněk", "Žofie"];
const SURNAME = ["Adámek", "Bartoš", "Beran", "Cibulka", "Coufal", "Čapek", "Černý", "Daněk", "Ďurica", "Dvořák", "Fiala", "Hájek", "Horák", "Chalupa", "Chmelař", "Ježek", "Kučera", "Lang", "Marek", "Novák", "Ouředník", "Pokorný", "Říha", "Řezníček", "Sedlák", "Svoboda", "Šimek", "Šťastný", "Tichý", "Ulrich", "Veselý", "Zelenka", "Žák", "Žilka"];

/** As many people as asked, the same every time. */
export function manyPeople(count: number): Person[] {
  return Array.from({ length: count }, (_, index) => {
    const given = GIVEN[(index * 7) % GIVEN.length]!, surname = SURNAME[(index * 13 + Math.floor(index / 24)) % SURNAME.length]!;
    const number = String(600_000_000 + index * 37).replace(/(\d{3})(?=\d)/g, "$1 ");
    return person(stored(index % 3 ? ICLOUD : GOOGLE, card(`many-${index}`, given, surname, {
      phones: [mobile(`+420 ${number}`)],
      ...(index % 2 === 0 && { emails: [{ address: `person${index}@example.com` }] }),
      ...(index % 5 === 0 && { organizations: studio }),
    })));
  });
}

export const manyState = (count = 5_000): PeopleState => ({ ...demoState, people: [...people, ...manyPeople(count - people.length)] });
