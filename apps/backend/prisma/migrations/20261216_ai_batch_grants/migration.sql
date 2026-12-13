CREATE TABLE `AiPointGrantBatch` (
  `operatorId` VARCHAR(191) NOT NULL,
  `batchId` CHAR(36) NOT NULL,
  `fingerprint` CHAR(64) NOT NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`operatorId`, `batchId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `AiPointLedger` ADD COLUMN `batchId` CHAR(36) NULL;
