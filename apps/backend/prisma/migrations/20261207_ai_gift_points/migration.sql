-- CreateTable
CREATE TABLE `AiPointAccount` (
    `userId` VARCHAR(191) NOT NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT false,
    `available` INTEGER NOT NULL DEFAULT 0,
    `reserved` INTEGER NOT NULL DEFAULT 0,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AiFeaturePrice` (
    `modelId` VARCHAR(191) NOT NULL,
    `feature` VARCHAR(32) NOT NULL,
    `points` INTEGER NOT NULL,
    `version` VARCHAR(36) NOT NULL,
    `operatorId` VARCHAR(191) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`modelId`, `feature`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AiPointRequest` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `messageId` VARCHAR(36) NOT NULL,
    `fingerprint` CHAR(64) NOT NULL,
    `modelId` VARCHAR(191) NOT NULL,
    `feature` VARCHAR(32) NOT NULL,
    `version` VARCHAR(36) NOT NULL,
    `points` INTEGER NOT NULL,
    `status` VARCHAR(16) NOT NULL,
    `result` JSON NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `AiPointRequest_userId_status_expiresAt_idx`(`userId`, `status`, `expiresAt`),
    UNIQUE INDEX `AiPointRequest_userId_messageId_key`(`userId`, `messageId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AiPointLedger` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `operatorId` VARCHAR(191) NULL,
    `requestId` VARCHAR(191) NULL,
    `operation` VARCHAR(16) NOT NULL,
    `points` INTEGER NOT NULL,
    `availableBefore` INTEGER NOT NULL,
    `availableAfter` INTEGER NOT NULL,
    `reservedBefore` INTEGER NOT NULL,
    `reservedAfter` INTEGER NOT NULL,
    `reason` VARCHAR(200) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AiPointLedger_userId_createdAt_idx`(`userId`, `createdAt`),
    INDEX `AiPointLedger_requestId_idx`(`requestId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

