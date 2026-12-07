-- Remembers how far the customer points movements (mundipesos) have been read.
-- SeenId is the highest movement seen in the previous run. A run only reads up to it, so a
-- movement that was still being saved by the POS during that run is not skipped.
CREATE TABLE IF NOT EXISTS `pointsnotificationcursor` (
  `DomainId` int NOT NULL,
  `ProcessedId` int NOT NULL,
  `SeenId` int NOT NULL,
  `ModifiedDate` datetime NOT NULL,
  PRIMARY KEY (`DomainId`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;

-- One row per email: it covers the account's movements after FromId, up to and including ThruId.
CREATE TABLE IF NOT EXISTS `pointsnotification` (
  `Id` int NOT NULL AUTO_INCREMENT,
  `DomainId` int NOT NULL,
  `CustomerAccountId` int NOT NULL,
  `FromId` int NOT NULL,
  `ThruId` int NOT NULL,
  `Status` varchar(20) NOT NULL COMMENT 'PENDING, SENT, FAILED, NO_EMAIL, SHARED_EMAIL, NO_CHANGES, EXPIRED, TEST',
  `Attempts` smallint NOT NULL DEFAULT '0',
  `CreateDate` datetime NOT NULL,
  `SentDate` datetime DEFAULT NULL,
  PRIMARY KEY (`Id`),
  UNIQUE KEY `UQ_PTSNOT_ACCOUNT` (`CustomerAccountId`,`ThruId`),
  KEY `IDX_PTSNOT_STATUS` (`DomainId`,`Status`)
) ENGINE=InnoDB DEFAULT CHARSET=latin1;
