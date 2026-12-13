CREATE TABLE `AiConversation` (
    `id` CHAR(36) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `mode` VARCHAR(16) NOT NULL,
    `tournamentId` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `deletedAt` DATETIME(3) NULL,
    PRIMARY KEY (`id`),
    INDEX `AiConversation_scope_idx` (`userId`, `mode`, `tournamentId`, `deletedAt`, `updatedAt`, `id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiPointRequest`
    ADD COLUMN `conversationId` CHAR(36) NULL,
    ADD INDEX `AiPointRequest_conversationId_createdAt_id_idx` (`conversationId`, `createdAt`, `id`),
    ADD CONSTRAINT `AiPointRequest_conversationId_fkey` FOREIGN KEY (`conversationId`) REFERENCES `AiConversation`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
