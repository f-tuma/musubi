// Generated from packages/design-system. Edit TypeScript sources and regenerate.
import SwiftUI

enum WidgetTokens {
  enum Layout {
    static let minListWidth: CGFloat = 180
    static let minListHeight: CGFloat = 180
    static let minCalendarWidth: CGFloat = 250
    static let minCalendarHeight: CGFloat = 280
    static let inset: CGFloat = 16
    static let radius: CGFloat = 30
    static let rowRadius: CGFloat = 22
    static let headerHeight: CGFloat = 48
    static let controlSize: CGFloat = 44
    static let controlGlyphSize: CGFloat = 24
    static let controlIconSize: CGFloat = 18
    static let footerHeight: CGFloat = 44
    static let taskCheckSize: CGFloat = 18
    static let metaIconSize: CGFloat = 12
    static let groupHeight: CGFloat = 24
    static let minGroupedListHeight: CGFloat = 256
    static let dividerWidth: CGFloat = 1
    static let headerActionGap: CGFloat = 4
    static let rowHeight: CGFloat = 48
    static let iosHeaderHeight: CGFloat = 32
    static let iosFooterHeight: CGFloat = 24
    static let iosRowHeight: CGFloat = 38
    static let rowGap: CGFloat = 4
    static let contentGap: CGFloat = 8
    static let stripeWidth: CGFloat = 2
    static let timeColumnWidth: CGFloat = 48
    static let timeColumnWideWidth: CGFloat = 96
    static let calendarWeekdayHeight: CGFloat = 24
    static let calendarDotRowHeight: CGFloat = 8
    static let calendarDotSize: CGFloat = 4
    static let calendarDotGap: CGFloat = 2
    static let calendarDotGroupWidth: CGFloat = 16
    static let calendarNumberAreaHeight: CGFloat = 24
    static let calendarTodaySize: CGFloat = 24
    static let calendarPillHeight: CGFloat = 20
    static let calendarPillGap: CGFloat = 2
    static let calendarPillInset: CGFloat = 4
    static let calendarPillRadius: CGFloat = 7
    static let calendarTodayRingWidth: CGFloat = 2
    static let calendarOverflowHeight: CGFloat = 12
    static let yearWidth: CGFloat = 32
    static let yearHeight: CGFloat = 24
  }
  enum Typography {
    static let titleSize: CGFloat = 14
    static let headerTitleSize: CGFloat = 18
    static let metaSize: CGFloat = 12
    static let groupSize: CGFloat = 11
    static let dateSize: CGFloat = 12
    static let statusSize: CGFloat = 12
    static let monthTitleSize: CGFloat = 20
    static let markSize: CGFloat = 24
    static let calendarDaySize: CGFloat = 13
    static let calendarNumberSize: CGFloat = 12
    static let calendarPillSize: CGFloat = 11
    static let calendarOverflowSize: CGFloat = 11
    static let yearSize: CGFloat = 16
  }
  static func surface(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 20 / 255.0, green: 31 / 255.0, blue: 52 / 255.0, opacity: 1) : Color(.sRGB, red: 255 / 255.0, green: 255 / 255.0, blue: 255 / 255.0, opacity: 1)
  }
  static func surfaceRaised(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 38 / 255.0, green: 54 / 255.0, blue: 90 / 255.0, opacity: 1) : Color(.sRGB, red: 255 / 255.0, green: 255 / 255.0, blue: 255 / 255.0, opacity: 1)
  }
  static func foreground(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 238 / 255.0, green: 243 / 255.0, blue: 251 / 255.0, opacity: 1) : Color(.sRGB, red: 20 / 255.0, green: 33 / 255.0, blue: 61 / 255.0, opacity: 1)
  }
  static func foregroundSecondary(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 169 / 255.0, green: 183 / 255.0, blue: 207 / 255.0, opacity: 1) : Color(.sRGB, red: 77 / 255.0, green: 90 / 255.0, blue: 115 / 255.0, opacity: 1)
  }
  static func accent(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 255 / 255.0, green: 145 / 255.0, blue: 124 / 255.0, opacity: 1) : Color(.sRGB, red: 200 / 255.0, green: 69 / 255.0, blue: 45 / 255.0, opacity: 1)
  }
  static func today(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 216 / 255.0, green: 83 / 255.0, blue: 58 / 255.0, opacity: 1) : Color(.sRGB, red: 200 / 255.0, green: 69 / 255.0, blue: 45 / 255.0, opacity: 1)
  }
  static func controlFill(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 238 / 255.0, green: 243 / 255.0, blue: 251 / 255.0, opacity: 1) : Color(.sRGB, red: 20 / 255.0, green: 33 / 255.0, blue: 61 / 255.0, opacity: 1)
  }
  static func onControl(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 20 / 255.0, green: 33 / 255.0, blue: 61 / 255.0, opacity: 1) : Color(.sRGB, red: 255 / 255.0, green: 255 / 255.0, blue: 255 / 255.0, opacity: 1)
  }
  static func line(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 42 / 255.0, green: 57 / 255.0, blue: 88 / 255.0, opacity: 1) : Color(.sRGB, red: 217 / 255.0, green: 227 / 255.0, blue: 239 / 255.0, opacity: 1)
  }
  static func dayFeedback(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 238 / 255.0, green: 243 / 255.0, blue: 251 / 255.0, opacity: 0.25) : Color(.sRGB, red: 20 / 255.0, green: 33 / 255.0, blue: 61 / 255.0, opacity: 0.25)
  }
  static func pillInk(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 20 / 255.0, green: 33 / 255.0, blue: 61 / 255.0, opacity: 1) : Color(.sRGB, red: 20 / 255.0, green: 33 / 255.0, blue: 61 / 255.0, opacity: 1)
  }
  static func pillInkLight(_ scheme: ColorScheme) -> Color {
    scheme == .dark ? Color(.sRGB, red: 255 / 255.0, green: 255 / 255.0, blue: 255 / 255.0, opacity: 1) : Color(.sRGB, red: 255 / 255.0, green: 255 / 255.0, blue: 255 / 255.0, opacity: 1)
  }
}
