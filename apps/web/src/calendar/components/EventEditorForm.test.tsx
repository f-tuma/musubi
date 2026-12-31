import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createEventFromForm,
	defaultEventFormValues,
	eventFormValues,
	updateEventFromForm,
	type EventFormValues,
} from "../event-form";
import { fixtureCalendars } from "../fixtures";
import { EventEditorForm } from "./EventEditorForm";
import { RecurrenceEditor } from "./RecurrenceEditor";

afterEach(cleanup);

const baseValues: EventFormValues = {
	...defaultEventFormValues("personal", "2026-07-08", "09:00"),
	title: "Planning",
};

function renderEditor(
	recurrence = "",
	onSubmit = vi.fn<(values: EventFormValues) => Promise<void>>(() =>
		Promise.resolve(),
	),
) {
	render(
		<EventEditorForm
			calendars={fixtureCalendars}
			initialValues={{ ...baseValues, recurrence }}
			onCancel={vi.fn()}
			onError={() => ({ message: "Save failed" })}
			onSubmit={onSubmit}
			submitLabel="Save"
			timeFormat="24h"
			weekStartsOn="monday"
		/>,
	);
	return onSubmit;
}

async function chooseRepeat(
	user: ReturnType<typeof userEvent.setup>,
	name: string,
) {
	await user.click(screen.getByRole("combobox", { name: "Repeat" }));
	await user.click(screen.getByRole("option", { name }));
}

describe("EventEditorForm custom recurrence", () => {
	it("submits an exact every-two-weeks rule on selected days after N occurrences", async () => {
		const user = userEvent.setup();
		const onSubmit = renderEditor();

		await chooseRepeat(user, "Custom recurrence");
		const interval = screen.getByRole("spinbutton", {
			name: "Recurrence interval",
		});
		await user.click(interval);
		await user.keyboard("{Control>}a{/Control}2");
		await user.click(screen.getByRole("button", { name: "Monday" }));
		await user.click(screen.getByRole("radio", { name: "After" }));
		const count = screen.getByRole("spinbutton", { name: "Occurrence count" });
		await user.click(count);
		await user.keyboard("{Control>}a{/Control}5");

		expect(screen.getByText(/^Every /).textContent).toBe(
			"Every 2 weeks on Mon, Wed, 5 times",
		);
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit).toHaveBeenCalledOnce();
		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(
			"FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;COUNT=5",
		);
	});

	it("moves an ordinary weekly preset with the event date", async () => {
		const user = userEvent.setup();
		const onSubmit = vi.fn<(values: EventFormValues) => Promise<void>>(() =>
			Promise.resolve(),
		);
		const props = {
			calendars: fixtureCalendars,
			initialValues: {
				...baseValues,
				recurrence: "FREQ=WEEKLY;BYDAY=WE",
			},
			onCancel: vi.fn(),
			onError: () => ({ message: "Save failed" }),
			onSubmit,
			submitLabel: "Save",
			timeFormat: "24h" as const,
			weekStartsOn: "monday" as const,
		};
		const { rerender } = render(<EventEditorForm {...props} />);

		rerender(
			<EventEditorForm
				{...props}
				when={{
					date: "2026-07-09",
					endDate: "2026-07-09",
					endTime: baseValues.endTime,
					isAllDay: false,
					startTime: baseValues.startTime,
				}}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe("FREQ=WEEKLY;BYDAY=TH");
	});

	it("moves a weekly preset with the date without dropping UNTIL", async () => {
		const user = userEvent.setup();
		const onSubmit = vi.fn<(values: EventFormValues) => Promise<void>>(() =>
			Promise.resolve(),
		);
		const recurrence =
			"RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261231T225959Z\nEXDATE:20260805T070000Z";
		const props = {
			calendars: fixtureCalendars,
			initialValues: { ...baseValues, recurrence },
			onCancel: vi.fn(),
			onError: () => ({ message: "Save failed" }),
			onSubmit,
			submitLabel: "Save",
			timeFormat: "24h" as const,
			weekStartsOn: "monday" as const,
		};
		const { rerender } = render(<EventEditorForm {...props} />);

		await chooseRepeat(user, "Every week");
		rerender(
			<EventEditorForm
				{...props}
				when={{
					date: "2026-07-09",
					endDate: "2026-07-09",
					endTime: baseValues.endTime,
					isAllDay: false,
					startTime: baseValues.startTime,
				}}
			/>,
		);
		expect(
			screen.getByRole("combobox", { name: "Repeat" }).textContent,
		).toContain("Every week");
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(
			"RRULE:FREQ=WEEKLY;BYDAY=TH;UNTIL=20261231T225959Z\nEXDATE:20260805T070000Z",
		);
	});

	it("keeps manually chosen custom weekdays when the date moves", async () => {
		const user = userEvent.setup();
		const onSubmit = vi.fn<(values: EventFormValues) => Promise<void>>(() =>
			Promise.resolve(),
		);
		const props = {
			calendars: fixtureCalendars,
			initialValues: {
				...baseValues,
				recurrence: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE",
			},
			onCancel: vi.fn(),
			onError: () => ({ message: "Save failed" }),
			onSubmit,
			submitLabel: "Save",
			timeFormat: "24h" as const,
			weekStartsOn: "monday" as const,
		};
		const { rerender } = render(<EventEditorForm {...props} />);

		rerender(
			<EventEditorForm
				{...props}
				when={{
					date: "2026-07-09",
					endDate: "2026-07-09",
					endTime: baseValues.endTime,
					isAllDay: false,
					startTime: baseValues.startTime,
				}}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(
			"FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE",
		);
	});

	it("does not allow removing the final weekly day", async () => {
		const user = userEvent.setup();
		renderEditor();

		await chooseRepeat(user, "Custom recurrence");

		expect(
			(screen.getByRole("button", { name: "Wednesday" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("initializes an existing supported custom rule", () => {
		renderEditor("FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,TH;COUNT=7");

		expect(
			screen.getByRole("combobox", { name: "Repeat" }).textContent,
		).toContain("Custom recurrence");
		expect(
			(
				screen.getByRole("spinbutton", {
					name: "Recurrence interval",
				}) as HTMLInputElement
			).value,
		).toBe("3");
		expect(
			screen.getByRole("button", { name: "Tuesday" }).getAttribute("aria-pressed"),
		).toBe("true");
		expect(screen.getByText("Every 3 weeks on Tue, Thu, 7 times")).toBeTruthy();
	});

	it("keeps an unsupported imported rule raw until explicit replacement", async () => {
		const user = userEvent.setup();
		const raw = "FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1";
		const onSubmit = renderEditor(raw);

		expect(screen.getByText(/cannot safely change/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(raw);

		await user.click(
			screen.getByRole("button", { name: "Replace with editable rule" }),
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(onSubmit.mock.calls[1]?.[0].recurrence).toBe("FREQ=WEEKLY;BYDAY=WE");
	});

	it("keeps the visible count and saved COUNT aligned through Never and After", async () => {
		const user = userEvent.setup();
		const onSubmit = renderEditor("FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=7");
		const ending = within(
			screen.getByRole("radiogroup", { name: "Recurrence ending" }),
		);

		await user.click(ending.getByRole("radio", { name: "Never" }));
		await user.click(ending.getByRole("radio", { name: "After" }));
		expect(
			(
				screen.getByRole("spinbutton", {
					name: "Occurrence count",
				}) as HTMLInputElement
			).value,
		).toBe("7");
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(
			"FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=7",
		);
	});

	it("restores empty recurrence numbers on blur instead of hiding stale rules", async () => {
		const user = userEvent.setup();
		const onSubmit = renderEditor("FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=7");
		const interval = screen.getByRole("spinbutton", {
			name: "Recurrence interval",
		});
		const count = screen.getByRole("spinbutton", { name: "Occurrence count" });

		await user.clear(interval);
		await user.tab();
		expect((interval as HTMLInputElement).value).toBe("2");
		await user.clear(count);
		await user.tab();
		expect((count as HTMLInputElement).value).toBe("7");
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(
			"FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=7",
		);
	});

	it("syncs numeric inputs when a controlled recurrence changes externally", () => {
		const { rerender } = render(
			<RecurrenceEditor
				date="2026-07-08"
				disabled={false}
				value="FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;COUNT=5"
				onChange={vi.fn()}
			/>,
		);

		rerender(
			<RecurrenceEditor
				date="2026-07-08"
				disabled={false}
				value="FREQ=WEEKLY;INTERVAL=4;BYDAY=WE;COUNT=8"
				onChange={vi.fn()}
			/>,
		);

		expect(
			(
				screen.getByRole("spinbutton", {
					name: "Recurrence interval",
				}) as HTMLInputElement
			).value,
		).toBe("4");
		expect(
			(
				screen.getByRole("spinbutton", {
					name: "Occurrence count",
				}) as HTMLInputElement
			).value,
		).toBe("8");
	});

	it("preserves EXDATE and UNTIL while editing an editable rule", async () => {
		const user = userEvent.setup();
		const onSubmit = renderEditor(
			"RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=WE;UNTIL=20261231T225959Z\nEXDATE:20260805T070000Z",
		);

		expect(screen.getByText(/currently ends on 2026-12-31/)).toBeTruthy();
		const interval = screen.getByRole("spinbutton", {
			name: "Recurrence interval",
		});
		await user.clear(interval);
		await user.type(interval, "3");
		await user.click(screen.getByRole("button", { name: "Save" }));

		expect(onSubmit.mock.calls[0]?.[0].recurrence).toBe(
			"RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=WE;UNTIL=20261231T225959Z\nEXDATE:20260805T070000Z",
		);

		const ending = within(
			screen.getByRole("radiogroup", { name: "Recurrence ending" }),
		);
		await user.click(ending.getByRole("radio", { name: "Never" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(onSubmit.mock.calls[1]?.[0].recurrence).toBe(
			"RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=WE\nEXDATE:20260805T070000Z",
		);
	});
});

describe("EventEditorForm event boundaries", () => {
	function editEvent(values: Partial<EventFormValues> = {}) {
		const event = createEventFromForm(
			{ ...baseValues, ...values },
			{ email: "alex@example.test", userId: "owner" },
			fixtureCalendars[0]!.color,
		);
		// Seed the independent end without relying on the serializer under test.
		event.end = values.isAllDay
			? new Date(`${values.endDate}T00:00:00Z`)
			: new Date(
					`${values.endDate ?? baseValues.endDate}T${values.endTime ?? baseValues.endTime}:00`,
				);
		const onSubmit = vi.fn(async (draft: EventFormValues) => {
			return void saved.push(updateEventFromForm(event, draft));
		});
		const saved: (typeof event)[] = [];
		render(
			<EventEditorForm
				calendars={fixtureCalendars}
				initialValues={eventFormValues(event)}
				onCancel={vi.fn()}
				onError={() => ({ message: "Save failed" })}
				onSubmit={onSubmit}
				submitLabel="Save"
				timeFormat="24h"
				weekStartsOn="monday"
			/>,
		);
		return { event, saved, onSubmit };
	}

	async function chooseDate(
		user: ReturnType<typeof userEvent.setup>,
		label: string,
		date: string,
	) {
		await user.click(
			screen.getByRole("button", { name: new RegExp(`^${label}:`) }),
		);
		const input = screen.getByRole("textbox", { name: "Exact date" });
		await user.clear(input);
		await user.type(input, date);
		await user.keyboard("{Enter}");
	}

	it.each([
		{ endDate: "2026-07-09", startTime: "23:00", endTime: "01:00" },
		{ endDate: "2026-07-11", startTime: "09:00", endTime: "10:00" },
		{ endDate: "2026-07-08", isAllDay: true },
		{ endDate: "2026-07-11", isAllDay: true },
	])(
		"preserves title-only boundaries %j on actual submission",
		async (values) => {
			const user = userEvent.setup();
			const { saved, event } = editEvent(values);
			await user.clear(screen.getByRole("textbox", { name: "Event title" }));
			await user.type(
				screen.getByRole("textbox", { name: "Event title" }),
				"Renamed",
			);
			await user.keyboard("{Control>}{Enter}{/Control}");
			expect(saved).toHaveLength(1);
			expect(saved[0]).toMatchObject({
				title: "Renamed",
				start: event.start,
				end: event.end,
			});
		},
	);

	it("moves a same-day timed end with Date, but preserves an independently selected end", async () => {
		const user = userEvent.setup();
		const { saved } = editEvent();
		await chooseDate(user, "Date", "2026-07-09");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(eventFormValues(saved[0]!)).toMatchObject({
			date: "2026-07-09",
			endDate: "2026-07-09",
		});
		await chooseDate(user, "Ends", "2026-07-12");
		await chooseDate(user, "Date", "2026-07-10");
		const endTime = screen.getByRole("combobox", { name: "End time" });
		await user.clear(endTime);
		await user.type(endTime, "01:00");
		await user.tab();
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(eventFormValues(saved[1]!)).toMatchObject({
			date: "2026-07-10",
			endDate: "2026-07-12",
			endTime: "01:00",
		});
		await chooseDate(user, "Date", "2026-07-13");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(screen.getByRole("alert").textContent).toContain(
			"End time must be after start time.",
		);
		expect(saved).toHaveLength(2);
	});

	it("keeps the all-day Ends picker inclusive and independent from Date", async () => {
		const user = userEvent.setup();
		const { saved } = editEvent({ isAllDay: true, endDate: "2026-07-08" });
		await chooseDate(user, "Ends", "2026-07-12");
		await chooseDate(user, "Date", "2026-07-10");
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect(saved[0]).toMatchObject({
			start: new Date("2026-07-10T00:00:00Z"),
			end: new Date("2026-07-12T00:00:00Z"),
			isAllDay: true,
		});
	});
});

describe("EventEditorForm panel all-day dates", () => {
	it("displays an exclusive end while keeping the canonical last date when choosing all-day", async () => {
		const user = userEvent.setup();
		const changed = vi.fn();
		render(<EventEditorForm
			calendars={fixtureCalendars}
			initialValues={{ ...baseValues, date: "2026-12-31", endDate: "2026-12-31", timeKind: "legacy-unknown", timeEditable: true }}
			layout="panel"
			onValuesChange={changed}
			onCancel={vi.fn()}
			onError={() => ({ message: "Save failed" })}
			onSubmit={vi.fn(async () => {})}
			submitLabel="Save"
			timeFormat="24h"
			weekStartsOn="monday"
		/>);
		await user.click(screen.getByRole("combobox", { name: "Time model" }));
		await user.click(screen.getByRole("option", { name: "All-day dates" }));
		expect(changed.mock.lastCall?.[0]).toMatchObject({
			isAllDay: true,
			endDate: "2026-12-31",
			timeKind: "all-day",
		});
		expect(screen.getByRole("button", { name: /^Ends:/ }).textContent).toContain("Friday, January 1, 2027");
		expect(changed.mock.lastCall?.[0].timeZone).toBeUndefined();
		expect(screen.getByRole("switch", { name: "All day" }).getAttribute("aria-checked")).toBe("true");
	});

	it.each([
		{ timeKind: undefined, endDate: "2026-03-29", expectedEnd: "2026-03-29" },
		{ timeKind: "legacy-unknown" as const, endDate: "2026-03-28", expectedEnd: "2026-03-29" },
		{ timeKind: "floating" as const, endDate: "2026-03-29", expectedEnd: "2026-03-29" },
		{ timeKind: "zoned" as const, endDate: "2026-04-02", expectedEnd: "2026-04-02" },
	])("keeps inclusive draft dates for $timeKind and adapts the exclusive panel picker", async ({ timeKind, endDate, expectedEnd }) => {
		const user = userEvent.setup();
		const changed = vi.fn();
		render(<EventEditorForm
			calendars={fixtureCalendars}
			initialValues={{ ...baseValues, date: "2026-03-29", endDate, timeKind }}
			layout="panel"
			onValuesChange={changed}
			onCancel={vi.fn()}
			onError={() => ({ message: "Save failed" })}
			onSubmit={vi.fn(async () => {})}
			submitLabel="Save"
			timeFormat="24h"
			weekStartsOn="monday"
		/>);
		await user.click(screen.getByRole("switch", { name: "All day" }));
		expect(changed.mock.lastCall?.[0]).toMatchObject({
			isAllDay: true,
			endDate: expectedEnd,
			timeKind: timeKind && timeKind !== "legacy-unknown" ? "all-day" : timeKind,
		});
		expect(changed.mock.lastCall?.[0].timeZone).toBeUndefined();
		expect(screen.getByRole("button", { name: "Help for end date" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: /^Ends:/ }));
		const exactDate = screen.getByRole("textbox", { name: "Exact date" });
		await user.clear(exactDate);
		await user.type(exactDate, "2026-03-29");
		expect(exactDate.getAttribute("aria-invalid")).toBe("true");
		await user.clear(exactDate);
		await user.type(exactDate, "2026-03-30");
		expect(exactDate.getAttribute("aria-invalid")).toBe("false");
	});
});

describe("EventEditorForm calendars", () => {
	it.each([["saved", true], ["new", false]])("a %s event outside its home", async (_kind, calendarLocked) => {
		const onSubmit = vi.fn<(values: EventFormValues) => Promise<void>>(() => Promise.resolve());
		render(
			<EventEditorForm
				calendarLocked={calendarLocked}
				calendars={fixtureCalendars}
				initialValues={{ ...baseValues, calendarIds: ["family-calendar"] }}
				onCancel={vi.fn()}
				onError={() => ({ message: "Save failed" })}
				onSubmit={onSubmit}
				submitLabel="Save"
				timeFormat="24h"
				weekStartsOn="monday"
			/>,
		);
		await userEvent.setup().click(screen.getByRole("button", { name: "Save" }));
		if (calendarLocked) expect(onSubmit.mock.lastCall?.[0].calendarIds).toEqual(["family-calendar"]);
		else {
			expect(onSubmit).not.toHaveBeenCalled();
			expect(screen.getByText("Choose a calendar.")).toBeTruthy();
		}
	});
});
