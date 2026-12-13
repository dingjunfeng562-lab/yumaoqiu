ALTER TABLE `AiPointRequest` ADD COLUMN `tournamentId` VARCHAR(191) NULL;
CREATE INDEX `AiPointRequest_tournamentId_createdAt_idx` ON `AiPointRequest`(`tournamentId`, `createdAt`);
CREATE INDEX `AiPointRequest_tournamentId_status_expiresAt_idx` ON `AiPointRequest`(`tournamentId`, `status`, `expiresAt`);
