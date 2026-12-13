CREATE TABLE `AiDailyGenerationUsage` (
    `day` CHAR(10) NOT NULL,
    `used` INTEGER NOT NULL DEFAULT 0,

    PRIMARY KEY (`day`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
