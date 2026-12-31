import { colors, fonts, styles } from "@/constants/theme";
import { ActivityIndicator, Text, View } from "react-native";
import { Feather } from "@expo/vector-icons";
import { Tap } from "@/components/ui/Tap";
import { ModeSwitch } from "@/components/cal/ModeSwitch";
import { YearStamp } from "@/components/calendar/YearStamp";
import { Mode } from "@musubi/calendar";
import Animated, { interpolate, SharedValue, useAnimatedStyle } from "react-native-reanimated";
import { SCREEN_HEADER_HEIGHT } from "@/constants/layout";

import type { ReactNode } from "react";

const BACK_BUTTON_SHIFT = 74;

type Props = {
  info?: ReactNode;
  onAgenda?: () => void;
  anchorDate: Date;
  calMode: Mode;
  onModeChange: (mode: Mode) => void;
  onBackToMonth?: () => void;
  drillSourceDate?: Date;
  drillProgress: SharedValue<number>;
  onTodayPress: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
};

export function CalendarHeader({
  anchorDate, calMode, onModeChange, onBackToMonth, drillSourceDate, drillProgress,
  onTodayPress, onRefresh, refreshing, info, onAgenda,
}: Props) {
  const drillRequested = !!onBackToMonth;
  // While drilled, the title continues to describe the month underneath. Only
  // its position changes; no header subtree or text content is swapped.
  const displayedDate = drillRequested ? (drillSourceDate ?? anchorDate) : anchorDate;
  const backStyle = useAnimatedStyle(() => ({
    opacity: drillProgress.value,
    transform: [{ translateX: interpolate(drillProgress.value, [0, 1], [-BACK_BUTTON_SHIFT, 0]) }],
  }));
  const titleStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: interpolate(drillProgress.value, [0, 1], [0, BACK_BUTTON_SHIFT]) }],
  }));

  return (
    // zIndex lifts the mode dropdown above the filter bar / calendar body below
    <View style={[styles.header, { zIndex: 30, height: SCREEN_HEADER_HEIGHT }]}>
      <View style={{ flex: 1, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, height: 44, justifyContent: 'center' }}>
          <Animated.View
            style={[{
              position: 'absolute', left: 0, zIndex: 2,
              flexDirection: 'row', alignItems: 'center',
              pointerEvents: onBackToMonth ? 'auto' : 'none',
            }, backStyle]}
          >
            <Tap
              onPress={onBackToMonth}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Back to month"
              style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', marginLeft: -7, paddingRight: 4 }}
            >
              <Feather name="chevron-left" size={22} color={colors.textPrimary} />
              <Text style={{ fontFamily: fonts.sansSemibold, fontSize: 14, color: colors.textPrimary }}>
                Month
              </Text>
            </Tap>
            <View style={{ width: 1, height: 20, backgroundColor: colors.borderMedium }} />
          </Animated.View>

          <Animated.View style={[{ alignSelf: 'flex-start', maxWidth: '100%' }, titleStyle]}>
            <ModeSwitch
              onAgenda={onAgenda}
              mode={calMode}
              onChange={onModeChange}
              trigger={(open) => (
                <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 4 }}>
                  <YearStamp date={displayedDate} size={15} />
                  <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.display, fontSize: 20, color: colors.textPrimary }}>
                    {displayedDate.toLocaleString("en-UK", { month: "long" })}
                  </Text>
                  <Feather name={open ? "chevron-up" : "chevron-down"} size={14} color={colors.textSecondary} />
                </View>
              )}
            />
          </Animated.View>
        </View>

        <View style={{ flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 2 }}>
          {info}
          <Tap
            onPress={onTodayPress}
            style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 6 }}
            accessibilityLabel="Go to today"
          >
            <Text style={{ color: colors.textSecondary, fontSize: 12 }}>TODAY</Text>
          </Tap>
          {onRefresh ? (
            refreshing ? (
              <View style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }} accessibilityLabel="Refreshing calendars"><ActivityIndicator size="small" color={colors.textSecondary} /></View>
            ) : (
              <Tap
                onPress={onRefresh}
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                accessibilityLabel="Refresh calendars"
              >
                <Feather name="refresh-cw" size={16} color={colors.textSecondary} />
              </Tap>
            )
          ) : null}
        </View>
      </View>
    </View>
  );
}
