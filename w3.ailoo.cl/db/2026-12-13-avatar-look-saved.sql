-- "Mi look": looks the customer saves with a name ("Mis looks"). A copy of the current look (table avatarlook)
-- at the moment of saving; the picture (ImageId) is shared, not copied.
CREATE TABLE IF NOT EXISTS `avatarlooksaved` (
  `Id` int NOT NULL AUTO_INCREMENT,
  `PartyId` int NOT NULL,
  `DomainId` int NOT NULL,
  `Name` varchar(60) NOT NULL,
  `Gender` varchar(6) NOT NULL,
  `BaseImageId` varchar(45) DEFAULT NULL COMMENT 'Personal avatar the look was made on; NULL = generic avatar',
  `Items` text NOT NULL COMMENT 'JSON, same format as avatarlook.Items',
  `ImageId` varchar(45) NOT NULL COMMENT 'Generated picture on the Ailoo CDN',
  `CreateDate` datetime NOT NULL,
  `UpdateDate` datetime NOT NULL,
  PRIMARY KEY (`Id`),
  KEY `IDX_AVATARLOOKSAVED_PARTY` (`PartyId`, `UpdateDate`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
