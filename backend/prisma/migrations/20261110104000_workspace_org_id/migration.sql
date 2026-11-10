-- AlterTable
ALTER TABLE "workspaces" ADD COLUMN     "orgId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_orgId_key" ON "workspaces"("orgId");

