CREATE TABLE `AiTournamentDraft` (
  `id` VARCHAR(191) NOT NULL,
  `userId` VARCHAR(191) NOT NULL,
  `payload` JSON NOT NULL,
  `status` VARCHAR(16) NOT NULL DEFAULT 'PREPARED',
  `tournamentId` VARCHAR(191) NULL,
  `confirmationKey` VARCHAR(80) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `AiTournamentDraft_tournamentId_key` (`tournamentId`),
  UNIQUE KEY `AiTournamentDraft_confirmationKey_key` (`confirmationKey`),
  KEY `AiTournamentDraft_userId_status_createdAt_idx` (`userId`, `status`, `createdAt`),
  CONSTRAINT `AiTournamentDraft_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User` (`id`) ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
