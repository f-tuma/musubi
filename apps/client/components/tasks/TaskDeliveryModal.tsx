import { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, ScrollView, Text, View } from "react-native";
import { ErrorText } from "@/components/ui/ErrorText";
import { Feather } from "@expo/vector-icons";
import type { TaskDelivery, TaskDeliveryTarget } from "@musubi/types";
import { taskDeliveryCanApply, taskDeliveryCanDiscard, taskDeliveryCanRemove, taskDeliveryCanResend, taskDeliveryCanRetry, taskDeliveryCreateDetail, taskDeliveryDiscardDetail, taskDeliveryLabel, taskDeliveryReason, taskDeliveryResendWarning, taskDeliveryUnseenDetail } from "@musubi/calendar";
import { useApi } from "@/services/api";
import { useServer } from "@/contexts/ServerContext";
import { useModalAnimation } from "@/hooks/useModalAnimation";
import { ModalPortal } from "@/components/ui/ModalPortal";
import { BottomSheetFrame } from "@/components/ui/BottomSheetFrame";
import { Btn } from "@/components/ui/Btn";
import { Tap } from "@/components/ui/Tap";
import { colors, styles } from "@/constants/theme";
import { userFacingError } from "@/lib/network";

export function TaskDeliveryModal({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { apiUrl, authClient } = useServer();
  const scope = JSON.stringify([apiUrl, authClient.useSession().data?.user.id, taskId]);
  return <ScopedTaskDelivery key={scope} taskId={taskId} onClose={onClose} />;
}

function ScopedTaskDelivery({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const api = useApi();
  const apiRef = useRef(api);
  useEffect(() => { apiRef.current = api; }, [api]);
  const [delivery, setDelivery] = useState<TaskDelivery>();
  const [loading, setLoading] = useState(true), [pending, setPending] = useState<string>(), [error, setError] = useState<string>();
  const request = useRef(0);
  const motion = useModalAnimation(true, onClose);
  const close = () => { if (!pending) void motion.handleClose(); };
  const read = useCallback(async (generation: number) => {
    try { const delivery = await apiRef.current.getTaskDelivery(taskId); if (generation === request.current) setDelivery(delivery); }
    catch (error) { if (generation === request.current) { setDelivery(undefined); setError(userFacingError(error, "Could not load task delivery.")); } }
    finally { if (generation === request.current) setLoading(false); }
  }, [taskId]);
  function refresh() { setLoading(true); setError(undefined); void read(++request.current); }
  useEffect(() => { const counter = request; void read(++counter.current); return () => { counter.current++; }; }, [read]);
  async function retry(target: TaskDeliveryTarget) {
    if (pending || !taskDeliveryCanRetry(target) && !taskDeliveryCanApply(target)) return;
    setPending(target.operationId); setError(undefined);
    const generation = ++request.current;
    try { const delivery = await apiRef.current.retryTaskDelivery(taskId, target.operationId); if (generation === request.current) setDelivery(delivery); }
    catch (error) { if (generation === request.current) { setError(userFacingError(error, "Could not retry task delivery.")); setDelivery(undefined); } }
    finally { if (generation === request.current) setPending(undefined); }
  }
  async function discard(target: TaskDeliveryTarget) {
    const shownRevision = delivery?.localRevision;
    if (pending || !taskDeliveryCanDiscard(target) || !shownRevision) return;
    setPending(target.operationId); setError(undefined);
    const generation = ++request.current;
    try { const delivery = await apiRef.current.discardTaskRecurrence(taskId, target.operationId, shownRevision); if (generation === request.current) { if (delivery) setDelivery(delivery); else void read(generation); } }
    catch (error) { if (generation === request.current) { setError(userFacingError(error, "Could not discard the change.")); setDelivery(undefined); } }
    finally { if (generation === request.current) setPending(undefined); }
  }
  async function settleCreate(target: TaskDeliveryTarget, choice: "remove-create" | "resend-create") {
    const shownRevision = delivery?.localRevision;
    if (pending || !(choice === "remove-create" ? taskDeliveryCanRemove(target) : taskDeliveryCanResend(target)) || !shownRevision) return;
    setPending(target.operationId); setError(undefined);
    const generation = ++request.current;
    try { const delivery = await apiRef.current.settleTaskCreate(taskId, target.operationId, shownRevision, choice); if (generation === request.current) { if (delivery) setDelivery(delivery); else void read(generation); } }
    catch (error) { if (generation === request.current) { setError(userFacingError(error, choice === "remove-create" ? "Could not remove the task." : "Could not send the task again.")); setDelivery(undefined); } }
    finally { if (generation === request.current) setPending(undefined); }
  }
  function confirmResend(target: TaskDeliveryTarget) {
    Alert.alert("Send again?", taskDeliveryResendWarning, [{ text: "Cancel", style: "cancel" }, { text: "Send again", onPress: () => void settleCreate(target, "resend-create") }]);
  }
  const actions = (target: TaskDeliveryTarget) => {
    if (taskDeliveryCanRemove(target)) return <>
      <Btn label="Remove" variant="secondary" loading={pending === target.operationId} disabled={!!pending} onPress={() => void settleCreate(target, "remove-create")} />
      {taskDeliveryCanResend(target) ? <Btn label="Send again" variant="secondary" disabled={!!pending} onPress={() => confirmResend(target)} /> : null}
    </>;
    if (taskDeliveryCanApply(target)) return <>
      <Btn label="Apply" variant="secondary" loading={pending === target.operationId} disabled={!!pending} onPress={() => void retry(target)} />
      {taskDeliveryCanDiscard(target) ? <Btn label="Discard change" variant="secondary" disabled={!!pending} onPress={() => void discard(target)} /> : null}
    </>;
    if (taskDeliveryCanDiscard(target)) return <Btn label="Discard change" variant="secondary" loading={pending === target.operationId} disabled={!!pending} onPress={() => void discard(target)} />;
    if (taskDeliveryCanRetry(target)) return <Btn label="Retry" variant="secondary" loading={pending === target.operationId} disabled={!!pending} onPress={() => void retry(target)} />;
    return null;
  };
  const detail = (target: TaskDeliveryTarget) => taskDeliveryCreateDetail(target) ?? (taskDeliveryCanApply(target) ? taskDeliveryUnseenDetail(target) : taskDeliveryCanDiscard(target) ? taskDeliveryDiscardDetail(target) : null);
  return <ModalPortal visible onRequestClose={close}><BottomSheetFrame motion={motion} onClose={close} dismissible={!pending} header={<View style={styles.modalTitleRow}><Text style={styles.modalTitle}>Task delivery</Text><Tap accessibilityLabel="Close task delivery" disabled={!!pending} onPress={close}><Feather name="x" size={20} color={colors.textSecondary} /></Tap></View>}>
    <ScrollView contentContainerStyle={{ padding: 20, gap: 16 }}>
      {loading ? <ActivityIndicator color={colors.textSecondary} /> : null}
      {error ? <ErrorText>{error}</ErrorText> : null}
      {delivery?.targets.map(target => <View key={target.operationId} style={{ gap: 8 }}><Text style={styles.fieldLabel}>{target.calendarName ?? "Calendar"}</Text><Text style={styles.fieldValueText}>{taskDeliveryLabel[target.status]}</Text>{target.reason ? <Text style={styles.fieldValueText}>{taskDeliveryReason[target.reason]}</Text> : null}{detail(target) ? <Text style={styles.fieldValueText}>{detail(target)}</Text> : null}{actions(target)}</View>)}
      {delivery && !delivery.targets.length ? <Text style={styles.fieldValueText}>No provider deliveries</Text> : null}
      <Btn label="Refresh" variant="secondary" loading={loading} disabled={!!pending} onPress={() => void refresh()} />
    </ScrollView>
  </BottomSheetFrame></ModalPortal>;
}
