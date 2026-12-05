import { Platform, Text, View } from "react-native";
import type { createVoiceStyles } from "../../lib/voice/voice-settings-styles";
import { NativeSwitch } from "../native/native-switch";

/** A call preference, as its own row in the group below. */
export type VoiceCallPref =
  | "callSounds"
  | "waitSound"
  | "callGreeting"
  | "autoLanguage"
  | "inAppRing";

type Row = {
  pref: VoiceCallPref;
  label: string;
  /** A value still loading from the device is null, and its switch stays disabled. */
  value: boolean | null;
  detail?: string;
  /** The CallKit-free ring is an iOS choice: Android rings with a foreground service. */
  iosOnly?: boolean;
};

/**
 * The call's own settings: its sounds and how its ring arrives. Each row reports the value
 * the caller chose, and stays disabled until the device has answered what it already holds.
 */
export function VoiceCallGroup({
  styles,
  rows,
  onChange,
}: {
  styles: ReturnType<typeof createVoiceStyles>;
  rows: Row[];
  onChange: (pref: VoiceCallPref, value: boolean) => void;
}) {
  const shown = rows.filter((row) => !row.iosOnly || Platform.OS === "ios");
  return (
    <View style={styles.group}>
      {shown.map((row, index) => (
        <View
          key={row.pref}
          style={index === 0 ? styles.groupRow : [styles.groupRow, styles.groupDivider]}
        >
          <View style={styles.rowCopy}>
            <Text style={styles.cardTitle}>{row.label}</Text>
            {row.detail ? <Text style={styles.rowDetail}>{row.detail}</Text> : null}
          </View>
          <NativeSwitch
            accessibilityLabel={row.label}
            value={row.value === true}
            disabled={row.value === null}
            onValueChange={(next) => onChange(row.pref, next)}
          />
        </View>
      ))}
    </View>
  );
}
