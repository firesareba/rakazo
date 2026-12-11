import { t } from "@lingui/core/macro";
import type { ImperativeRouter, NativeStackNavigationOptions } from "expo-router";
import { Pressable, View } from "react-native";
import { iosAtLeast } from "../../../lib/native/native-controls";
import { NativeSymbol } from "../../native/native-symbol";

export function openInvite(router: ImperativeRouter) {
  router.push("/invite");
}

/**
 * A chat header's right side, in the desktop header's order: the call button first when the
 * chat can be called, then the group's settings button in a group or the invite gift in a bot
 * chat when the account can invite. The bot's own actions live in its profile, which the title
 * opens. The chat route declares it when the screen is created, so the title is centred against
 * it from the first frame; both use this one builder so the items never change shape.
 */
export function threadHeaderRight({
  inGroup,
  readOnly,
  color,
  onCall,
  onGroupSettings,
  onInvite,
}: {
  inGroup: boolean;
  readOnly: boolean;
  color: string;
  /** Starts (or reopens) the call; absent when the chat cannot be called. */
  onCall?: () => void;
  onGroupSettings: () => void;
  /** Opens the invite sheet; absent when the account cannot invite. */
  onInvite?: () => void;
}): NativeStackNavigationOptions {
  const items: Array<{
    label: string;
    ios: "phone" | "gearshape" | "gift";
    android: "call-outline" | "settings-outline" | "gift-outline";
    onPress: () => void;
  }> = [];
  if (onCall)
    items.push({ label: t`Call`, ios: "phone", android: "call-outline", onPress: onCall });
  if (inGroup) {
    items.push({
      label: t`Group settings`,
      ios: "gearshape",
      android: "settings-outline",
      onPress: onGroupSettings,
    });
  } else if (onInvite) {
    items.push({
      label: t`Invite a friend`,
      ios: "gift",
      android: "gift-outline",
      onPress: onInvite,
    });
  }
  // Undefined, not an empty list, so an older iOS header keeps a Restore button set elsewhere.
  if (readOnly || !items.length) {
    return { headerRight: undefined, unstable_headerRightItems: undefined };
  }
  return {
    ...(iosAtLeast(26)
      ? {
          unstable_headerRightItems: () =>
            items.map((item) => ({
              type: "button" as const,
              label: item.label,
              accessibilityLabel: item.label,
              icon: { type: "sfSymbol" as const, name: item.ios },
              onPress: item.onPress,
            })),
        }
      : { unstable_headerRightItems: undefined }),
    headerRight: () => (
      <View style={{ flexDirection: "row", gap: 14 }}>
        {items.map((item) => (
          <Pressable
            key={item.label}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            hitSlop={8}
            onPress={item.onPress}
          >
            <NativeSymbol ios={item.ios} android={item.android} size={21} color={color} />
          </Pressable>
        ))}
      </View>
    ),
  };
}
