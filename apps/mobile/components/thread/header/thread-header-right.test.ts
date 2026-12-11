import { expect, it, vi } from "vitest";
import { threadHeaderRight } from "./thread-header-right";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  Pressable: () => null,
  View: () => null,
}));
vi.mock("../../../lib/native/native-controls", () => ({ iosAtLeast: () => true }));
vi.mock("../../native/native-symbol", () => ({ NativeSymbol: () => null }));

type RightItem = { type: string; label: string; icon: { name: string }; onPress: () => void };
const rightItems = (options: ReturnType<typeof threadHeaderRight>) =>
  (options.unstable_headerRightItems?.({ tintColor: undefined } as never) ?? []) as RightItem[];

it("puts the call button first in a bot chat, before the invite gift", () => {
  const onCall = vi.fn();
  const onInvite = vi.fn();
  const items = rightItems(
    threadHeaderRight({
      inGroup: false,
      readOnly: false,
      color: "#000",
      onCall,
      onGroupSettings: vi.fn(),
      onInvite,
    }),
  );
  expect(items.map((item) => item.icon.name)).toEqual(["phone", "gift"]);
  expect(items[0]).toMatchObject({ label: "Call", accessibilityLabel: "Call" });
  items[0]!.onPress();
  expect(onCall).toHaveBeenCalledOnce();
  items[1]!.onPress();
  expect(onInvite).toHaveBeenCalledOnce();
});

it("puts the call button first in a group chat, before group settings", () => {
  const items = rightItems(
    threadHeaderRight({
      inGroup: true,
      readOnly: false,
      color: "#000",
      onCall: vi.fn(),
      onGroupSettings: vi.fn(),
    }),
  );
  expect(items.map((item) => item.icon.name)).toEqual(["phone", "gearshape"]);
});

it("leaves the call button out when the chat cannot be called", () => {
  const items = rightItems(
    threadHeaderRight({
      inGroup: false,
      readOnly: false,
      color: "#000",
      onGroupSettings: vi.fn(),
      onInvite: vi.fn(),
    }),
  );
  expect(items.map((item) => item.icon.name)).toEqual(["gift"]);
});

it("offers no header buttons in a read-only chat", () => {
  const options = threadHeaderRight({
    inGroup: false,
    readOnly: true,
    color: "#000",
    onCall: vi.fn(),
    onGroupSettings: vi.fn(),
    onInvite: vi.fn(),
  });
  expect(options.headerRight).toBeUndefined();
  expect(options.unstable_headerRightItems).toBeUndefined();
});
