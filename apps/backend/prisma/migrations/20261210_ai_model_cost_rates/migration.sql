CREATE TABLE `AiModelCostRate` (
    `provider` VARCHAR(64) NOT NULL,
    `modelId` VARCHAR(191) NOT NULL,
    `inputRate` DECIMAL(12,6) NOT NULL,
    `cachedRate` DECIMAL(12,6) NULL,
    `outputRate` DECIMAL(12,6) NOT NULL,
    `version` VARCHAR(36) NOT NULL,
    `operatorId` VARCHAR(191) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    PRIMARY KEY (`provider`, `modelId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiPointRequest` ADD COLUMN `costRateSnapshot` JSON NULL;
ALTER TABLE `AiModelCall` ADD COLUMN `estimatedCostCny` DECIMAL(22,12) NULL;
