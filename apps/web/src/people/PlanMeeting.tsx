import { invitedEmail, planCalendars, planSlots, type PersonEntry } from "@musubi/people";
import type { PeopleSpace } from "@musubi/people/react";
import { useMemo, useState, type RefObject } from "react";
import { CalendarShape } from "~/calendar/components/CalendarShape";
import { Button } from "~/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Empty } from "~/components/ui/empty";
import { Field, FieldLegend, FieldSet } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { ItemGroup } from "~/components/ui/item";
import { Row, RowAction } from "~/components/ui/row";
import { Segmented } from "~/components/ui/segmented";
import { Select } from "~/components/ui/select";
import { PersonFace } from "./PersonFace";

const LENGTHS = [30, 60, 120] as const;
const OTHER_LENGTH = 90;
const SLOTS_SHOWN = 3;
const DAY_MINUTES = 720;

function PlanBody({ entry, space }: { entry: PersonEntry; space: PeopleSpace }) {
  const { nameOf, now, plan, state, timeZone, words } = space, { t } = words, { card } = entry;
  const calendars = useMemo(() => planCalendars(state.calendars), [state.calendars]);
  const [title, setTitle] = useState("");
  const [length, setLength] = useState<string>("60");
  const [other, setOther] = useState(`${OTHER_LENGTH}`);
  const [calendarID, setCalendarID] = useState(calendars[0]?.id ?? "");
  const [chosen, setChosen] = useState<number | null>(null);
  const [showsAll, setShowsAll] = useState(false);

  const minutes = Math.min(Number(length === "other" ? other : length) || 0, DAY_MINUTES);
  const slots = useMemo(() => planSlots(state, card, minutes, now, timeZone), [state, card, minutes, now, timeZone]);
  const slot = slots.find(item => item.start === chosen) ?? slots[0];
  const calendar = calendars.find(item => item.id === calendarID);
  const guest = calendar ? invitedEmail(card, calendar) : null;
  const name = nameOf(entry), withName = t("plan.title", { name });
  const when = slot ? t("when.on", { day: words.day(slot.start, now), time: words.time(slot.start) }) : "";

  return (
    <>
      <DialogHeader><DialogTitle className="wrap-anywhere">{withName}</DialogTitle></DialogHeader>
      <DialogBody>
        <Field label={t("plan.name")}><Input placeholder={t("plan.placeholder")} value={title} onChange={event => setTitle(event.target.value)} /></Field>
        <ItemGroup>
          <Row detail={guest ? t("plan.invited", { email: guest }) : t("plan.notInvited")} icon={<PersonFace entry={entry} size="default" />} label={<span className="truncate">{name}</span>} />
        </ItemGroup>
        <FieldSet>
          <FieldLegend>{t("plan.when")}</FieldLegend>
          <div className="flex gap-2">
            <Segmented
              className="flex-1"
              label={t("plan.length")}
              options={[...LENGTHS.map(value => ({ label: words.length(value), value: `${value}` })), { label: t("plan.lengthOther"), value: "other" }]}
              value={length}
              onChange={value => { setLength(value); setChosen(null); }}
            />
            {length === "other" ? <Input aria-label={t("plan.minutes")} autoFocus className="w-20 flex-none" inputMode="numeric" value={other} onChange={event => setOther(event.target.value.replace(/\D/g, "").slice(0, 3))} /> : null}
          </div>
          {slots.length > 0 ? (
            <ItemGroup aria-label={t("plan.when")} role="group" variant="tiles">
              {slots.slice(0, showsAll ? undefined : SLOTS_SHOWN).map(item => (
                <RowAction
                  aria-pressed={item === slot}
                  detail={item.mention ? words.title(item.mention) : undefined}
                  key={item.start}
                  label={<span className="truncate">{words.dayTitle(item.start, now)}</span>}
                  selected={item === slot}
                  showChevron={false}
                  size="compact"
                  value={words.span(item.start, item.end)}
                  onClick={() => setChosen(item.start)}
                />
              ))}
            </ItemGroup>
          ) : (
            <Empty title={t(state.meetingsKnown.length > 0 ? "plan.none" : "plan.unknown")} />
          )}
          {!showsAll && slots.length > SLOTS_SHOWN ? <Button className="self-start" size="compact" variant="ghost" onClick={() => setShowsAll(true)}>{t("plan.more")}</Button> : null}
        </FieldSet>
        {calendars.length > 1 ? (
          <Field label={t("plan.calendar")}>
            <Select
              label={t("plan.calendar")}
              options={calendars.map(item => ({
                icon: <CalendarShape color={item.color} shape={item.shape} />,
                label: t("plan.from", { calendar: item.name, account: item.account }),
                textValue: t("plan.from", { calendar: item.name, account: item.account }),
                value: item.id,
              }))}
              value={calendarID}
              onChange={setCalendarID}
            />
          </Field>
        ) : null}
      </DialogBody>
      <DialogFooter>
        <Button
          className="w-full"
          disabled={!slot || !calendar}
          onClick={() => {
            if (slot && calendar) plan({ title: title.trim() || withName, start: slot.start, end: slot.end, calendarID: calendar.id, guestEmail: guest }, name);
          }}
        >
          {slot ? t(guest ? "plan.invite" : "plan.add", { when }) : t("card.plan")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** Time with one person: my free time, one offer a day. */
export function PlanMeeting({ returnFocus, space }: { returnFocus: RefObject<HTMLElement | null>; space: PeopleSpace }) {
  const { planned, startPlan, words: { t } } = space;
  return (
    <Dialog open={planned !== null} onOpenChange={open => { if (!open) startPlan(null); }}>
      <DialogContent aria-describedby={undefined} closeLabel={t("plan.close")} returnFocus={returnFocus} size="compact">
        {planned ? <PlanBody entry={planned} key={planned.id} space={space} /> : null}
      </DialogContent>
    </Dialog>
  );
}
