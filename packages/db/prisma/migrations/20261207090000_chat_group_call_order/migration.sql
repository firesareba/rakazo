-- The group's call order: where each member sits and what it leads there.
ALTER TABLE "chat_group_members" ADD COLUMN "callRank" INTEGER;
ALTER TABLE "chat_group_members" ADD COLUMN "callRole" TEXT NOT NULL DEFAULT '';

-- Existing groups get their members in the order they joined, so a call this
-- release starts has an order rather than an arbitrary one.
UPDATE "chat_group_members" AS "member"
SET "callRank" = "ranked"."rank"
FROM (
  SELECT
    "id",
    row_number() OVER (PARTITION BY "groupId" ORDER BY "createdAt" ASC, "id" ASC) AS "rank"
  FROM "chat_group_members"
) AS "ranked"
WHERE "member"."id" = "ranked"."id";

CREATE UNIQUE INDEX "chat_group_members_groupId_callRank_key" ON "chat_group_members"("groupId", "callRank");