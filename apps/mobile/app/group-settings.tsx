import { useLingui } from "@lingui/react/macro";
import {
  GROUP_CALL_ROLE_MAX_LENGTH,
  GROUP_MEMBER_MAX,
  GROUP_MEMBER_MIN,
  GROUP_NAME_MAX_LENGTH,
} from "@rakazo/contracts";
import { useQuery } from "@tanstack/react-query";
import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useContext, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { BotMemberPicker } from "../components/bots/bot-member-picker";
import { glassHeaderOptions } from "../components/native/glass-title";
import { NativeActionButton } from "../components/native/native-action-button";
import { NativeSymbol } from "../components/native/native-symbol";
import { selectedSpaceId } from "../lib/api/api";
import type { MobileBot, MobileGroup } from "../lib/api/mobile-types";
import { errorText } from "../lib/api/user-error";
import { alertGroupNotDeleted, confirmDeleteGroup, deleteGroup } from "../lib/bots/bot-lifecycle";
import { CallKeyboardContext } from "../lib/calls/call-keyboard-context";
import {
  notifyArchivedChatsChanged,
  onArchivedChatsChanged,
} from "../lib/inbox/archived/archived-chats";
import { useSideInsets } from "../lib/layout/side-insets";
import { announceToScreenReader } from "../lib/native/announce";
import { native, useMobileTokens } from "../lib/native/native";
import { formRead, queryClient, rpcQuery, useSave } from "../lib/query/query";
import type { SettingsTarget } from "../lib/query/settings-target";

export default function GroupSettingsScreen() {
  const rootAvoidsKeyboard = useContext(CallKeyboardContext);
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const tokens = useMobileTokens();
  const router = useRouter();
  const { groupId } = useLocalSearchParams<{ groupId: string }>();
  // The group belongs to the Space it was opened in; its reads and saves stay there.
  const [spaceId] = useState(() => selectedSpaceId() ?? undefined);
  const target: SettingsTarget | undefined = spaceId ? { scope: "space", spaceId } : undefined;
  const groupsQuery = useQuery(formRead(rpcQuery("groups/list", undefined, spaceId)), queryClient);
  const botsQuery = useQuery(formRead(rpcQuery("bots/list", undefined, spaceId)), queryClient);
  const { refetch: refetchGroups } = groupsQuery;
  const { refetch: refetchBots } = botsQuery;
  const [group, setGroup] = useState<MobileGroup | null>(null);
  const [bots, setBots] = useState<MobileBot[]>([]);
  const [name, setName] = useState("");
  const deselected = useRef(new Set<string>());
  // The group as last read, which edits made since are kept over.
  const baseline = useRef<MobileGroup | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  /** The order members hold the floor on a call, highest first, as this visit edits it. */
  const [callOrder, setCallOrder] = useState<string[]>([]);
  const [callRoles, setCallRoles] = useState<Record<string, string>>({});
  const [missing, setMissing] = useState(false);
  const readError = groupsQuery.error ?? botsQuery.error;
  const loadError = readError
    ? errorText(readError, t`Could not load group`)
    : missing
      ? t`Group not found`
      : null;

  // A failed read is shown here and read out once, when it appears.
  useEffect(() => {
    if (loadError) announceToScreenReader(loadError);
  }, [loadError]);

  useEffect(
    () =>
      onArchivedChatsChanged(() => {
        // A change in another selected Space is not this group's.
        if ((selectedSpaceId() ?? undefined) !== spaceId) return;
        void refetchGroups();
        void refetchBots();
      }),
    [spaceId, refetchGroups, refetchBots],
  );

  useEffect(() => {
    // Only what this visit read: a copy an earlier one left is not the group as it is now.
    const groups = groupsQuery.isFetchedAfterMount ? groupsQuery.data : undefined;
    const nextBots = botsQuery.isFetchedAfterMount ? botsQuery.data : undefined;
    if (!groups || !nextBots) return;
    const nextGroup = groups.find((row) => row.id === groupId);
    setMissing(!nextGroup);
    if (!nextGroup) {
      baseline.current = null;
      setGroup(null);
      return;
    }
    const ids = new Set([
      ...nextBots.map((bot) => bot.id),
      ...nextGroup.members.map((member) => member.botId),
    ]);
    const previous = baseline.current;
    const previousMembers = new Set(previous?.members.map((member) => member.botId));
    // Another group opened in place starts from its own read, not the previous group's edits.
    const initial = previous?.id !== nextGroup.id;
    if (initial) {
      deselected.current.clear();
      const ordered = [...nextGroup.members].sort(
        (left, right) => (left.callRank ?? Infinity) - (right.callRank ?? Infinity),
      );
      setCallOrder(ordered.map((member) => member.botId));
      setCallRoles(Object.fromEntries(ordered.map((member) => [member.botId, member.callRole])));
    }
    const previousName = previous?.name;
    baseline.current = nextGroup;
    setGroup(nextGroup);
    setName((current) => (initial || current === previousName ? nextGroup.name : current));
    setSelected((current) =>
      initial
        ? nextGroup.members.map((member) => member.botId)
        : [
            ...new Set([
              ...nextGroup.members
                .filter(
                  (member) =>
                    !deselected.current.has(member.botId) &&
                    (!previousMembers.has(member.botId) || current.includes(member.botId)),
                )
                .map((member) => member.botId),
              ...current.filter((id) => !previousMembers.has(id) && ids.has(id)),
            ]),
          ],
    );
    setBots(nextBots.filter((bot) => !bot.archivedAt));
  }, [
    groupsQuery.isFetchedAfterMount,
    groupsQuery.data,
    botsQuery.isFetchedAfterMount,
    botsQuery.data,
    groupId,
  ]);

  const saving = useSave({
    target,
    save: async (
      input: {
        groupId: string;
        name?: string;
        botIds?: string[];
        expectedBotIds?: string[];
        callOrder?: { botId: string; callRank: number; callRole: string }[];
      },
      send,
    ) => {
      if (input.name || input.botIds || input.callOrder) await send("groups/update", input);
    },
    onSaved: () => router.back(),
    // Each failed save is read out, so a repeat of the same failure is heard again.
    onFailed: (failure) => announceToScreenReader(errorText(failure, t`Could not save group`)),
    closesScreen: true,
  });
  const pending = saving.pending;
  const error = saving.error ? errorText(saving.error, t`Could not save group`) : null;
  const removal = useSave({
    target,
    save: async (removedId: string, send) => {
      await deleteGroup(removedId, send);
      notifyArchivedChatsChanged();
    },
    onSaved: () => router.replace("/"),
    onFailed: alertGroupNotDeleted,
    closesScreen: true,
  });

  /** The order being edited, reconciled with the members currently selected. */
  const orderedSelected = [
    ...callOrder.filter((id) => selected.includes(id)),
    ...selected.filter((id) => !callOrder.includes(id)),
  ];

  function moveInCallOrder(botId: string, delta: number) {
    setCallOrder((current) => {
      const order = [
        ...current.filter((id) => selected.includes(id)),
        ...selected.filter((id) => !current.includes(id)),
      ];
      const index = order.indexOf(botId);
      const next = index + delta;
      if (index < 0 || next < 0 || next >= order.length) return current;
      const moving = order[index];
      const displaced = order[next];
      if (!moving || !displaced) return current;
      order[index] = displaced;
      order[next] = moving;
      return order;
    });
  }

  function save() {
    if (!groupId || !group) return;
    const input: {
      groupId: string;
      name?: string;
      botIds?: string[];
      expectedBotIds?: string[];
      callOrder?: { botId: string; callRank: number; callRole: string }[];
    } = { groupId };
    if (name.trim() !== group.name) input.name = name.trim();
    const memberIds = group.members.map((member) => member.botId).join(",");
    if (selected.join(",") !== memberIds) {
      input.botIds = selected;
      input.expectedBotIds = group.members.map((member) => member.botId);
    }
    const desired = orderedSelected.map((botId, index) => ({
      botId,
      callRank: index + 1,
      callRole: (callRoles[botId] ?? "").trim(),
    }));
    const byId = new Map(group.members.map((member) => [member.botId, member]));
    const orderChanged =
      desired.length !== group.members.length ||
      desired.some((entry) => {
        const member = byId.get(entry.botId);
        return !member || member.callRank !== entry.callRank || member.callRole !== entry.callRole;
      });
    if (orderChanged) input.callOrder = desired;
    saving.run(input);
  }

  function remove() {
    if (groupId && group) confirmDeleteGroup(group, () => removal.run(groupId));
  }

  return (
    <>
      <Stack.Screen options={glassHeaderOptions(t`Group settings`)} />
      <ScrollView
        style={[{ flex: 1, backgroundColor: tokens.background }, sideInsets]}
        contentContainerStyle={{ padding: 24 }}
        automaticallyAdjustKeyboardInsets={!rootAvoidsKeyboard}
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
      >
        <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t`Name`}</Text>
        <TextInput
          value={name}
          onChangeText={setName}
          maxLength={GROUP_NAME_MAX_LENGTH}
          placeholder={t`Group name`}
          placeholderTextColor={tokens.mutedForeground}
          returnKeyType="done"
          style={{
            marginTop: 8,
            backgroundColor: native.fill,
            borderRadius: 11,
            padding: 14,
            color: tokens.foreground,
            fontSize: 16,
          }}
        />
        {group ? (
          <BotMemberPicker
            key={group.id}
            bots={bots}
            selected={selected}
            onChange={(next) => {
              for (const id of selected) {
                if (!next.includes(id)) deselected.current.add(id);
              }
              for (const id of next) deselected.current.delete(id);
              setSelected(next);
            }}
            onOpenBot={(bot) =>
              router.push({ pathname: "/bot-profile", params: { botId: bot.id, name: bot.name } })
            }
            disabled={pending}
          />
        ) : null}
        {group && orderedSelected.length ? (
          <View style={{ marginTop: 24 }}>
            <Text style={{ color: tokens.mutedForeground, fontSize: 14 }}>{t`Call order`}</Text>
            <Text style={{ color: tokens.mutedForeground, fontSize: 13, marginTop: 4 }}>
              {t`Who speaks first on a group call, and what each of them leads.`}
            </Text>
            <View
              style={{
                marginTop: 8,
                backgroundColor: native.fill,
                borderRadius: 11,
                paddingHorizontal: 14,
                paddingVertical: 6,
              }}
            >
              {orderedSelected.map((botId, index) => {
                const member =
                  group.members.find((candidate) => candidate.botId === botId) ??
                  bots.find((candidate) => candidate.id === botId);
                const memberName = member?.name ?? botId;
                return (
                  <View
                    key={botId}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      paddingVertical: 8,
                      gap: 8,
                    }}
                  >
                    <Text style={{ color: tokens.mutedForeground, width: 22 }}>{index + 1}</Text>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: tokens.foreground, fontSize: 16 }}>{memberName}</Text>
                      <TextInput
                        accessibilityLabel={`${memberName}, ${t`Call role`}`}
                        value={callRoles[botId] ?? ""}
                        onChangeText={(value) =>
                          setCallRoles((current) => ({ ...current, [botId]: value }))
                        }
                        maxLength={GROUP_CALL_ROLE_MAX_LENGTH}
                        placeholder={t`Head of research`}
                        placeholderTextColor={tokens.mutedForeground}
                        editable={!pending}
                        style={{ color: tokens.foreground, fontSize: 14, paddingVertical: 2 }}
                      />
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${memberName}: ${t`Move up`}`}
                      disabled={pending || index === 0}
                      hitSlop={8}
                      onPress={() => moveInCallOrder(botId, -1)}
                    >
                      <NativeSymbol
                        ios="chevron.up"
                        android="chevron-up"
                        color={index === 0 ? tokens.mutedForeground : tokens.foreground}
                      />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`${memberName}: ${t`Move down`}`}
                      disabled={pending || index === orderedSelected.length - 1}
                      hitSlop={8}
                      onPress={() => moveInCallOrder(botId, 1)}
                    >
                      <NativeSymbol
                        ios="chevron.down"
                        android="chevron-down"
                        color={
                          index === orderedSelected.length - 1
                            ? tokens.mutedForeground
                            : tokens.foreground
                        }
                      />
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}
        {error || loadError ? (
          <Text accessibilityRole="alert" style={{ color: tokens.destructive, marginTop: 12 }}>
            {error ?? loadError}
          </Text>
        ) : null}
        <NativeActionButton
          disabled={
            !name.trim() ||
            selected.length < GROUP_MEMBER_MIN ||
            selected.length > GROUP_MEMBER_MAX ||
            pending
          }
          label={pending ? t`Saving…` : t`Save`}
          onPress={save}
          style={{ marginTop: 24 }}
        />
        {groupId ? (
          <NativeActionButton
            label={t`Pages`}
            onPress={() => router.push({ pathname: "/pages", params: { groupId } })}
            style={{ marginTop: 16 }}
          />
        ) : null}
        <NativeActionButton
          label={t`Delete group`}
          onPress={remove}
          prominence="destructive"
          style={{ marginTop: 16 }}
        />
      </ScrollView>
    </>
  );
}
