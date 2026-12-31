import { Feather } from "@expo/vector-icons";
import type { CalendarTask } from "@musubi/calendar";
import type { Event } from "@musubi/types";
import { Pressable, View } from "react-native";
import { colors } from "@/constants/theme";
import { useCalendarText } from "./text";

/** The circle of a task. It says that the task can be ticked off here. */
export function TaskCheck({ onCheck, task }: { onCheck?: (event: Event) => void; task: CalendarTask }) {
  const { t } = useCalendarText();
  const done = task.calendarTask.status === "completed";
  const name = task.title || t("untitled");
  return (
    <Pressable
      accessibilityLabel={done ? t("task.uncheck", { name }) : t("task.check", { name })}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: done, disabled: !onCheck }}
      disabled={!onCheck}
      onPress={() => onCheck?.(task)}
      style={{ alignItems: "center", height: 44, justifyContent: "center", marginRight: -10, width: 44 }}
    >
      <View style={{
        alignItems: "center", backgroundColor: done ? colors.borderStrong : undefined, borderColor: colors.borderStrong,
        borderRadius: 12, borderWidth: 2.5, height: 24, justifyContent: "center", width: 24,
      }}>
        {done && <Feather color={colors.surfaceRowDone} name="check" size={14} />}
      </View>
    </Pressable>
  );
}
