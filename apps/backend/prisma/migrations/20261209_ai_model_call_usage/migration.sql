CREATE TABLE `AiModelCall` (
    `id` VARCHAR(191) NOT NULL,
    `requestId` VARCHAR(191) NOT NULL,
    `phase` VARCHAR(16) NOT NULL,
    `outcome` VARCHAR(16) NOT NULL,
    `inputTokens` INTEGER NULL,
    `outputTokens` INTEGER NULL,
    `cachedTokens` INTEGER NULL,
    `totalTokens` INTEGER NULL,
    `durationMs` INTEGER NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AiModelCall_requestId_createdAt_idx`(`requestId`, `createdAt`),
    INDEX `AiModelCall_createdAt_id_idx`(`createdAt`, `id`),
    PRIMARY KEY (`id`),
    CONSTRAINT `AiModelCall_requestId_fkey` FOREIGN KEY (`requestId`) REFERENCES `AiPointRequest`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
