CREATE TABLE `AiPointExchangeRate` (
    `projectId` VARCHAR(191) NOT NULL,
    `version` INTEGER NOT NULL,
    `previousPoints` INTEGER NOT NULL,
    `pointsPerYuan` INTEGER NOT NULL,
    `operatorId` VARCHAR(191) NOT NULL,
    `effectiveAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (`projectId`, `version`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiPointPurchase` ADD COLUMN `exchangeVersion` INTEGER NOT NULL DEFAULT 0;
