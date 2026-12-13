CREATE TABLE `AiPointPurchase` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `clientOrderId` CHAR(36) NOT NULL,
    `projectId` VARCHAR(191) NOT NULL,
    `skuId` VARCHAR(191) NOT NULL,
    `amountFen` INTEGER NOT NULL,
    `points` INTEGER NOT NULL,
    `pointsPerYuan` INTEGER NOT NULL,
    `priceVersion` INTEGER NOT NULL,
    `quoteVersion` CHAR(64) NOT NULL,
    `status` VARCHAR(16) NOT NULL DEFAULT 'CREATING',
    `purchaseUrl` TEXT NULL,
    `expiresAt` DATETIME(3) NULL,
    `tradeNo` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `AiPointPurchase_tradeNo_key`(`tradeNo`),
    UNIQUE INDEX `AiPointPurchase_userId_clientOrderId_key`(`userId`, `clientOrderId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
