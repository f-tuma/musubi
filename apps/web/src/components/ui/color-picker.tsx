import { calendarPigment } from "@musubi/design-system";
import {
  MICROSOFT_CALENDAR_COLORS,
  MUSUBI_CALENDAR_COLORS,
  nearestMicrosoftCalendarColor,
} from "@musubi/types";
import { Check } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  useId,
  useRef,
  useState,
} from "react";
import { cn } from "~/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";

const option =
  "group/option grid min-h-16 min-w-0 cursor-pointer place-items-center content-center gap-1.5 rounded-button px-1 py-1.5 text-12 text-muted-foreground transition-colors duration-fast hover:bg-hover focus-visible:bg-hover aria-selected:font-semibold aria-selected:text-foreground max-sm:min-h-20";
const swatch = "grid size-9 place-content-center rounded-full bg-pigment text-pigment-ink";

const COLUMNS = 3;

export type ColorPickerProps = {
  className?: string;
  disabled?: boolean;
  label: string;
  onChange: (value: string) => void;
  provider?: string | null;
  value: string;
};

function displayName(name: string) {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/^./, (character) => character.toUpperCase());
}

/**
 * The named calendar colours. Opening it never changes anything: a stored
 * colour from outside the palette is shown as the nearest one, and `onChange`
 * runs only when the person picks.
 *
 * Outlook keeps its own nine, so its calendars choose among those.
 */
export function ColorPicker({
  className,
  disabled = false,
  label,
  onChange,
  provider,
  value,
}: ColorPickerProps) {
  const id = useId();
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const microsoft = provider === "microsoft";
  const palette = microsoft ? MICROSOFT_CALENDAR_COLORS : MUSUBI_CALENDAR_COLORS;
  const shown = microsoft ? nearestMicrosoftCalendarColor(value).name : calendarPigment(value).name;
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState<string>(shown);

  function moveFocus(event: KeyboardEvent, current: number) {
    const last = palette.length - 1;
    const target = {
      ArrowDown: current + COLUMNS,
      ArrowLeft: current - 1,
      ArrowRight: current + 1,
      ArrowUp: current - COLUMNS,
      End: last,
      Home: 0,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const name = palette[Math.max(0, Math.min(last, target))]!.name;
    setActive(name);
    optionRefs.current.get(name)?.focus();
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) setActive(shown);
        setOpen(nextOpen);
      }}
    >
      <PopoverTrigger asChild>
        <button
          aria-label={`${label}: ${displayName(shown)}`}
          data-slot="color-picker"
          className={cn("inline-grid size-control flex-none cursor-pointer place-content-center rounded-button bg-input transition-colors duration-fast hover:enabled:bg-secondary-hover disabled:cursor-not-allowed in-data-[slot=item-group]:bg-panel", className)}
          disabled={disabled}
          style={{ "--pigment": calendarPigment(value).color } as CSSProperties}
          type="button"
        >
          <span aria-hidden="true" className="size-6 rounded-full bg-pigment" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        data-ui="color-picker-popover"
        align="center"
        aria-labelledby={`${id}-title`}
        className="w-80"
        side="bottom"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          requestAnimationFrame(() => optionRefs.current.get(active)?.focus());
        }}
      >
        <div className="px-4 pt-4 max-sm:pt-6">
          <h2 className="font-display text-20 leading-tight font-bold text-foreground" id={`${id}-title`}>
            Choose color
          </h2>
          {/* Why the palette is short, and nothing more: the swatches explain themselves. */}
          {microsoft ? <p className="mt-1 text-13 leading-snug text-muted-foreground">Outlook supports these colors.</p> : null}
        </div>
        <div
          aria-label={`${label} options`}
          className="grid grid-cols-3 gap-2 p-4 max-sm:py-5"
          data-provider={microsoft ? "microsoft" : "musubi"}
          role="listbox"
        >
          {palette.map(({ hex, name }, index) => (
            <button
              aria-selected={name === shown}
              className={option}
              key={name}
              ref={(node) => {
                if (node) optionRefs.current.set(name, node);
                else optionRefs.current.delete(name);
              }}
              role="option"
              tabIndex={active === name ? 0 : -1}
              type="button"
              onClick={() => {
                onChange(hex);
                setOpen(false);
              }}
              onFocus={() => setActive(name)}
              onKeyDown={(event) => moveFocus(event, index)}
            >
              <span aria-hidden="true" className={swatch} style={{ "--pigment": hex, "--pigment-ink": calendarPigment(hex).ink } as CSSProperties}>
                {name === shown ? <Check size={18} strokeWidth={2} /> : null}
              </span>
              <span>{displayName(name)}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
