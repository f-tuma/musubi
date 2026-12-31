# @musubi/design-system

The values every Musubi client shares: the two colour schemes, the ten calendar
colours, the fonts, the spacing and type scales, corners, shadows, control
heights and motion durations. Renderer-free — web
turns them into CSS custom properties, native consumes the same numbers as
density-independent points.

Theme and foundation tokens name purposes (`textSecondary`, `surfaceSunken`) rather
than renderers. `widget-tokens.ts` composes those values into the home-screen
widget appearance contract, shared by Agenda, Calendar and Tasks.

## Generated files

`pnpm generate` writes the following files from the TypeScript sources. They are
committed, and the test suite fails if they are stale:

| File | For |
| --- | --- |
| `src/colors.css` | The two schemes as CSS custom properties |
| `src/foundations.css` | Spacing, type, radii, control heights, motion |
| `src/tailwind.css` | The web utility theme over the same values |
| `design-tokens.json` | The same values in the W3C design-tokens shape |
| `apps/client/modules/musubi-agenda-widget/android/src/main/res/values/musubi_widget_tokens.xml` | Widget colours, dp geometry and sp type |
| `apps/client/modules/musubi-agenda-widget/android/src/main/res/values-night/musubi_widget_tokens.xml` | Widget dark colours; shared dimensions inherit from the default set |
| `apps/client/widgets/ios/WidgetTokens.swift` | SwiftUI widget colours, point geometry and type roles |

The native paths are relative to the repository root. Never edit generated
files by hand. Edit `theme-tokens.ts`, `foundation-tokens.ts` or `widget-tokens.ts`
and regenerate. The Android adapter preserves alpha as `#AARRGGBB`; design tools
receive `#RRGGBBAA`. Widget tests check generated-file staleness and contrast
after Android's alpha rounding. The widget snapshot carries one of the ten
calendar colours, all of which take the same dark text in both themes.

RemoteViews use the system sans instead of the app's own fonts. Scalable type keeps titles at 14sp, metadata at
12sp and calendar pills at 11sp; resize changes visible content rather than
shrinking that type. Named control glyphs use a 24dp visual size inside 44dp
touch targets, so enlarged text cannot clip the refresh/settings symbols.
Native device checks must verify font scale and the optical result.

## Calendar colours

`MUSUBI_CALENDAR_COLORS` in `@musubi/types` holds the ten colours a calendar can
be given, because the server stores them and sends them to providers.
`calendar-tokens.ts` adds how each is drawn: the gradient of what is ahead, the
colour of what is over, and the text on both.

Other colours arrive from Google, Apple, Outlook and older versions of Musubi.
`calendarPigment(stored)` returns the nearest of the ten and its text, for
drawing only. Never save its result: the stored colour changes only when the
owner picks another one.

## Fonts

Figtree and Bricolage Grotesque, both under the SIL Open Font License 1.1. Every
client bundles them from `@expo-google-fonts`; nothing loads from Google at run
time.

## Editing tokens in a design tool

`design-tokens.json` is the one layer of the design that can be edited outside
the repository without either copy drifting. Import it, change colours or
spacing, export it back, and the values map onto the code one-for-one — leaf keys
are the token names exactly as the code spells them (`light.surfaceCanvas`, not
`light.surface.canvas`), so nothing needs a translation table on the way home.

Colours are 8-digit hex when translucent (`#14213d66`) and 6-digit when not, in
the source as well. Dimensions and durations carry their unit (`16px`, `220ms`).

Check an export before applying it:

```
pnpm check-tokens ~/Downloads/musubi-tokens.json
```

It prints what changed and then runs the palette's own contrast rules over the
result. Exit 1 means a text colour
stopped clearing 4.5:1 somewhere — those lines must not be applied. Tokens the
file omits are left alone; keys that are not Musubi tokens are listed and ignored.

Exit 1 also means a colour lost its alpha. That check runs before the contrast
one, because contrast cannot catch it: a scrim flattened from `#14213d66` to
`#14213d` hides the page it should only dim.

It never writes `theme-tokens.ts`. That file says where each value may be used,
and a generator would replace all of it with a hex code.

### What Penpot can hold

Measured against Penpot 2.x through its plugin API, not assumed:

- **Colour tokens are opaque.** Eight-digit hex and `rgba()` both resolve to
  6-digit hex; `hsla()` is rejected outright. So `scrim`, `calendarPad` and the
  shadow colours are **not** pushed into Penpot. A solid stand-in would be a trap
  that looks editable.
- **`tokens.addTheme()` is broken** — it rejects every argument shape with
  `Value not valid`. So there is no Light/Dark theme switch; the scheme is changed
  by activating the `light` or `dark` token set directly, which is the API's
  documented manual path.
- Spacing, type sizes, radii and control heights all travel intact as
  `spacing`/`fontSizes`/`borderRadius`/`dimension` tokens. Motion durations do
  not: Penpot has no duration or number token type.

Components and screens deliberately do not travel. A design tool can redraw a
dialog, but nothing keeps the drawing and the code in step afterwards. Storybook
shows the implemented components, screens and layers in both themes; the stories
use production components.

## Contrast is checked, not asserted

`contrast.ts` computes WCAG relative luminance, and `theme-tokens.test.ts` uses
it to prove that every token carrying words clears 4.5:1 wherever it can land,
calendar colours included, and that marks without words clear 3:1. A token edited in a design tool has to pass the same check before it
comes back in — which is the reason the check lives beside the values rather than
in an audit somewhere.
