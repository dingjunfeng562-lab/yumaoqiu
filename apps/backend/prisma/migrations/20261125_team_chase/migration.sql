ALTER TABLE `TeamCompetition` MODIFY COLUMN `format` ENUM('SINGLE_ELIMINATION','ROUND_ROBIN','GROUP_ROUND_ROBIN','GROUP_PLUS_KNOCKOUT','GROUP_PLUS_KNOCKOUT_STD','CHASE') NOT NULL DEFAULT 'SINGLE_ELIMINATION';
ALTER TABLE `TeamCompetition` ADD COLUMN `chaseConfig` JSON NULL;
CREATE TABLE `TeamChaseGame` (
  `id` varchar(191) NOT NULL,
  `teamMatchId` varchar(191) NOT NULL,
  `gameNo` int NOT NULL,
  `target` int NOT NULL DEFAULT 55,
  `breakpoints` JSON NULL,
  `status` varchar(191) NOT NULL DEFAULT 'PENDING',
  `side1Score` int NOT NULL DEFAULT 0,
  `side2Score` int NOT NULL DEFAULT 0,
  `segmentIndex` int NOT NULL DEFAULT 0,
  `servingSide` int NULL,
  `winnerTeamId` varchar(191) NULL,
  `startedAt` datetime(3) NULL,
  `finishedAt` datetime(3) NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT current_timestamp(3),
  `updatedAt` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `TeamChaseGame_teamMatchId_gameNo_key` (`teamMatchId`,`gameNo`),
  KEY `TeamChaseGame_teamMatchId_idx` (`teamMatchId`),
  CONSTRAINT `TeamChaseGame_teamMatchId_fkey` FOREIGN KEY (`teamMatchId`) REFERENCES `TeamMatch` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE `TeamChaseSegment` (
  `id` varchar(191) NOT NULL,
  `gameId` varchar(191) NOT NULL,
  `idx` int NOT NULL,
  `itemId` varchar(191) NULL,
  `side1Player1Id` varchar(191) NULL,
  `side1Player2Id` varchar(191) NULL,
  `side2Player1Id` varchar(191) NULL,
  `side2Player2Id` varchar(191) NULL,
  `side1Score` int NOT NULL DEFAULT 0,
  `side2Score` int NOT NULL DEFAULT 0,
  `startedAt` datetime(3) NULL,
  `finishedAt` datetime(3) NULL,
  `createdAt` datetime(3) NOT NULL DEFAULT current_timestamp(3),
  `updatedAt` datetime(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `TeamChaseSegment_gameId_idx_key` (`gameId`,`idx`),
  KEY `TeamChaseSegment_gameId_idx` (`gameId`),
  CONSTRAINT `TeamChaseSegment_gameId_fkey` FOREIGN KEY (`gameId`) REFERENCES `TeamChaseGame` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
