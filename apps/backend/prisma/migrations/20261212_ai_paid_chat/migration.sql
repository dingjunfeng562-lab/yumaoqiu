ALTER TABLE `AiPointRequest`
    ADD COLUMN `paidProjectId` VARCHAR(191) NULL,
    ADD COLUMN `paidAttemptAt` DATETIME(3) NULL,
    ADD COLUMN `paidReceiptId` VARCHAR(191) NULL;

CREATE UNIQUE INDEX `AiPointRequest_paidReceiptId_key` ON `AiPointRequest`(`paidReceiptId`);
